import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThan, Not, Repository } from 'typeorm';
import { cohortKeys, enrollmentKeys, revUserKeys } from './devrev-keys';
import {
  DevRevApiError,
  DevRevClient,
  firstArray,
  idOf,
} from './devrev.client';
import { DevRevSyncConfig } from './devrev-sync.config';
import {
  DevRevLeafType,
  DevRevSync,
  DevRevSyncStatus,
  NO_USER_ID,
} from './entities/devrev-sync.entity';
import {
  FieldMap,
  cohortKeyFields,
  payloadHash,
  toCustomFields,
} from './lms-payloads';

/** Which cohort, pathway and course a DevRevSync row belongs to, for /status and resync. */
export interface RowScope {
  cohortId?: string | null;
  pathwayId?: string | null;
  courseId?: string | null;
}

export interface CustomObjectUpsert extends RowScope {
  leafType: DevRevLeafType;
  uniqueKey: string;
  /** Our key, stored in DevRevSync and sent as tnt__external_id. */
  externalId: string;
  title: string;
  fields: FieldMap;
  /** The learner; NO_USER_ID for course records. */
  userId: string;
}

/** A record written (or found) in DevRev: its row and DevRev ID. */
export interface SyncedRecord {
  row: DevRevSync;
  /** The DevRev ID; a placeholder in dry-run, which never stores IDs. */
  devrevId: string;
}

/**
 * A parent the user service owns (Rev User, aspire_cohort) isn't in DevRev
 * and DEVREV_SYNC_CREATE_PARENTS is off. Retryable: the user service's own
 * sync is expected to create it.
 */
export class ParentMissingError extends Error {
  readonly retryable = true;
  constructor(
    readonly parent: DevRevLeafType,
    readonly key: string,
  ) {
    super(`${parent} ${key} is not in DevRev yet`);
    this.name = 'ParentMissingError';
  }
}

const TENANT_FRAGMENT = { tenant_fragment: true };

/**
 * Rounds of retry-failed a record gets after its job used up its attempts
 * ("auto-retry every 15 minutes, up to 3 more times").
 */
export const AUTO_RETRY_ROUNDS = 3;

function requireId(response: any, what: string): string {
  const id = idOf(response);
  if (!id) throw new Error(`DevRev returned no id for ${what}`);
  return id;
}

/**
 * Writes single DevRev records and keeps DevRevSync in step with them.
 * Every method is safe to repeat: creates carry a unique_key, and Rev Users
 * are found by external_ref. The LMS owns aspire_course and
 * aspire_course_track records, so updates send the title and every field.
 */
@Injectable()
export class DevRevRecordService {
  private readonly logger = new Logger('DevRevSync');

  constructor(
    private readonly client: DevRevClient,
    private readonly config: DevRevSyncConfig,
    @InjectRepository(DevRevSync)
    private readonly syncRepository: Repository<DevRevSync>,
  ) {}

  /**
   * Create or update one custom object by unique_key. It is looked up by
   * tnt__external_id first; a conflicting create means another job created
   * it meanwhile, so it is found again and updated.
   */
  async upsertCustomObject(input: CustomObjectUpsert): Promise<SyncedRecord> {
    const row = await this.findOrNewRow(
      input.leafType,
      input.externalId,
      input.userId,
      input,
    );
    row.uniqueKey = input.uniqueKey;

    const customFields = toCustomFields(input.fields);
    const hash = payloadHash({ title: input.title, customFields });
    if (this.isUnchanged(row, hash)) return { row, devrevId: row.devrevId! };

    const update = async (id: string) => {
      await this.client.post('custom-objects.update', {
        id,
        title: input.title,
        custom_schema_spec: TENANT_FRAGMENT,
        custom_fields: customFields,
      });
      return id;
    };

    return this.recording(row, hash, async () => {
      if (row.devrevId) {
        try {
          return await update(row.devrevId);
        } catch (error) {
          // Deleted in DevRev by hand: forget the ID and find or create it again.
          if (!(error instanceof DevRevApiError) || !error.isNotFound)
            throw error;
          row.devrevId = null;
        }
      }

      // Not stored yet (new row, or a lost ID): look before creating.
      const existingId = await this.findCustomObjectId(
        input.leafType,
        input.externalId,
      );
      if (existingId) return update(existingId);

      try {
        return idOf(
          await this.client.post('custom-objects.create', {
            leaf_type: input.leafType,
            unique_key: input.uniqueKey,
            title: input.title,
            custom_schema_spec: TENANT_FRAGMENT,
            custom_fields: customFields,
          }),
        );
      } catch (error) {
        if (!(error instanceof DevRevApiError) || !error.isConflict)
          throw error;
      }
      // Created by another job in the meantime.
      const createdId = await this.findCustomObjectId(
        input.leafType,
        input.externalId,
      );
      if (!createdId) {
        // Most likely the list doesn't show a just-created record yet: retry.
        throw new DevRevApiError(
          `${input.leafType}: unique_key exists but no record has external_id ${input.externalId}`,
          'custom-objects.list',
          null,
          true,
          null,
          null,
          null,
        );
      }
      return update(createdId);
    });
  }

  /**
   * DevRev ID of a learner's Rev User, for the rev_user field: the stored
   * row, then a lookup by external_ref, then (if allowed) a create with key
   * fields only. The user service owns the Rev User and fills it in.
   */
  async resolveRevUser(userId: string): Promise<string> {
    const externalId = revUserKeys(userId).externalId;
    const row = await this.findRow(DevRevLeafType.REV_USER, externalId);
    if (row?.devrevId) return row.devrevId;

    const found = await this.findRevUserId(userId);
    if (found) {
      await this.rememberId(
        row,
        DevRevLeafType.REV_USER,
        externalId,
        userId,
        found,
      );
      return found;
    }
    // Dry-run lookups always come back empty, so a missing parent says nothing
    // there: use a placeholder so the record payloads still get logged.
    if (this.config.dryRun) return `don:dry-run:rev_user:${userId}`;
    if (!this.config.createParents) {
      throw new ParentMissingError(DevRevLeafType.REV_USER, userId);
    }
    const created = requireId(
      await this.client.post('rev-users.create', {
        display_name: userId,
        external_ref: userId,
      }),
      `rev_user ${userId}`,
    );
    await this.rememberId(
      row,
      DevRevLeafType.REV_USER,
      externalId,
      userId,
      created,
    );
    this.logger.log(`rev_user ${userId}: created with key fields only`);
    return created;
  }

  /**
   * DevRev ID of a cohort's aspire_cohort record, for the aspire_cohort
   * field: the stored row, then a lookup by tnt__external_id, then (if
   * allowed) a create with key fields only. The user service owns the cohort
   * record: its next cohort sync finds the stub (409) and fills it in.
   */
  async resolveCohort(cohortId: string): Promise<string> {
    const keys = cohortKeys(cohortId);
    const row = await this.findRow(
      DevRevLeafType.ASPIRE_COHORT,
      keys.externalId,
    );
    if (row?.devrevId) return row.devrevId;

    const remember = (id: string) =>
      this.rememberId(
        row,
        DevRevLeafType.ASPIRE_COHORT,
        keys.externalId,
        NO_USER_ID,
        id,
        { cohortId },
      );

    const found = await this.findCustomObjectId(
      DevRevLeafType.ASPIRE_COHORT,
      keys.externalId,
    );
    if (found) {
      await remember(found);
      return found;
    }
    // Dry-run lookups always come back empty: use a placeholder.
    if (this.config.dryRun) return `don:dry-run:aspire_cohort:${cohortId}`;
    if (!this.config.createParents) {
      throw new ParentMissingError(DevRevLeafType.ASPIRE_COHORT, cohortId);
    }

    let created: string;
    try {
      created = requireId(
        await this.client.post('custom-objects.create', {
          leaf_type: DevRevLeafType.ASPIRE_COHORT,
          unique_key: keys.uniqueKey,
          title: cohortId,
          custom_schema_spec: TENANT_FRAGMENT,
          custom_fields: toCustomFields(cohortKeyFields(cohortId)),
        }),
        `aspire_cohort ${cohortId}`,
      );
    } catch (error) {
      if (!(error instanceof DevRevApiError) || !error.isConflict) throw error;
      const existing = await this.findCustomObjectId(
        DevRevLeafType.ASPIRE_COHORT,
        keys.externalId,
      );
      if (!existing) throw error;
      created = existing;
    }
    await remember(created);
    this.logger.log(`aspire_cohort ${cohortId}: created with key fields only`);
    return created;
  }

  /**
   * DevRev ID of the learner's alp_enrollment for a cohort, for the
   * alp_enrollment field on event_attendance. Optional: undefined when the
   * user service hasn't created it (never created here). Found IDs are
   * stored; a miss is looked up again on the next sync.
   */
  async findEnrollment(
    userId: string,
    cohortId: string,
  ): Promise<string | undefined> {
    const keys = enrollmentKeys(userId, cohortId);
    const row = await this.findRow(
      DevRevLeafType.ALP_ENROLLMENT,
      keys.externalId,
    );
    if (row?.devrevId) return row.devrevId;
    const found = await this.findCustomObjectId(
      DevRevLeafType.ALP_ENROLLMENT,
      keys.externalId,
    );
    if (found) {
      await this.rememberId(
        row,
        DevRevLeafType.ALP_ENROLLMENT,
        keys.externalId,
        userId,
        found,
        { cohortId },
      );
      return found;
    }
    return this.config.dryRun
      ? `don:dry-run:alp_enrollment:${keys.externalId}`
      : undefined;
  }

  /**
   * Whether this record was ever written to DevRev. An unpublished course
   * that never was is left out rather than created as Unpublished.
   */
  async wasSynced(
    leafType: DevRevLeafType,
    externalId: string,
  ): Promise<boolean> {
    return !!(await this.findRow(leafType, externalId))?.devrevId;
  }

  /** Records that a record could not be written yet, for /status and retry-failed. */
  async markWaiting(
    leafType: DevRevLeafType,
    externalId: string,
    userId: string,
    scope: RowScope,
    reason: string,
  ): Promise<void> {
    const row = await this.findOrNewRow(leafType, externalId, userId, scope);
    row.status = DevRevSyncStatus.FAILED;
    row.attempts = (row.attempts ?? 0) + 1;
    row.lastError = reason.slice(0, 2000);
    await this.syncRepository.save(row);
  }

  /**
   * Mark records so the next sync re-sends them in full: these learners'
   * course_track and event_attendance records, and the course records of a cohort, pathway or
   * course being resynced.
   */
  async markForResync(
    userIds: string[],
    courses: RowScope | null = null,
  ): Promise<number> {
    const reset = { payloadHash: null, status: DevRevSyncStatus.PENDING };
    let affected = 0;
    for (let i = 0; i < userIds.length; i += 1000) {
      const result = await this.syncRepository.update(
        {
          userId: In(userIds.slice(i, i + 1000)),
          leafType: In([
            DevRevLeafType.COURSE_TRACK,
            DevRevLeafType.EVENT_ATTENDANCE,
          ]),
        },
        reset,
      );
      affected += result.affected ?? 0;
    }
    const scope = Object.entries(courses ?? {}).filter(([, v]) => !!v);
    if (scope.length > 0) {
      const result = await this.syncRepository.update(
        { leafType: DevRevLeafType.COURSE, ...Object.fromEntries(scope) },
        reset,
      );
      affected += result.affected ?? 0;
    }
    return affected;
  }

  /**
   * Learners with a FAILED record (one retrying can fix) still within
   * AUTO_RETRY_ROUNDS. REJECTED records and those past the limit need a resync.
   */
  async userIdsToRetry(): Promise<string[]> {
    const rows = await this.syncRepository.find({
      select: ['userId'],
      where: {
        status: DevRevSyncStatus.FAILED,
        userId: Not(NO_USER_ID),
        attempts: LessThan(this.config.maxAttempts * (1 + AUTO_RETRY_ROUNDS)),
      },
    });
    return [...new Set(rows.map((r) => r.userId))];
  }

  /**
   * Courses with a FAILED aspire_course record still within
   * AUTO_RETRY_ROUNDS, for course jobs (which have no learner).
   */
  async courseIdsToRetry(): Promise<string[]> {
    const rows = await this.syncRepository.find({
      select: ['courseId'],
      where: {
        leafType: DevRevLeafType.COURSE,
        status: DevRevSyncStatus.FAILED,
        attempts: LessThan(this.config.maxAttempts * (1 + AUTO_RETRY_ROUNDS)),
      },
    });
    return [
      ...new Set(
        rows.map((r) => r.courseId).filter((id): id is string => !!id),
      ),
    ];
  }

  private async findRevUserId(userId: string): Promise<string | undefined> {
    const list = await this.client.post('rev-users.list', {
      external_ref: [userId],
    });
    return idOf(firstArray(list)[0]);
  }

  private async findCustomObjectId(
    leafType: DevRevLeafType,
    externalId: string,
  ): Promise<string | undefined> {
    const list = await this.client.post('custom-objects.list', {
      leaf_type: leafType,
      filter: ['eq', '$custom_fields.tnt__external_id', externalId],
    });
    return idOf(firstArray(list)[0]);
  }

  /** Stores a parent's DevRev ID; the LMS never writes the parent's fields. */
  private async rememberId(
    row: DevRevSync | null,
    leafType: DevRevLeafType,
    externalId: string,
    userId: string,
    devrevId: string,
    scope: RowScope = {},
  ): Promise<void> {
    if (this.config.dryRun) return;
    const target =
      row ?? (await this.findOrNewRow(leafType, externalId, userId, scope));
    target.devrevId = devrevId;
    target.status = DevRevSyncStatus.SYNCED;
    target.lastSyncedAt = new Date();
    await this.syncRepository.save(target);
  }

  private findRow(
    leafType: DevRevLeafType,
    externalId: string,
  ): Promise<DevRevSync | null> {
    return this.syncRepository.findOne({ where: { leafType, externalId } });
  }

  private async findOrNewRow(
    leafType: DevRevLeafType,
    externalId: string,
    userId: string,
    scope: RowScope,
  ): Promise<DevRevSync> {
    const existing = await this.findRow(leafType, externalId);
    if (existing) {
      existing.cohortId = scope.cohortId ?? existing.cohortId;
      existing.pathwayId = scope.pathwayId ?? existing.pathwayId;
      existing.courseId = scope.courseId ?? existing.courseId;
      return existing;
    }
    return this.syncRepository.create({
      leafType,
      externalId,
      userId,
      cohortId: scope.cohortId ?? null,
      pathwayId: scope.pathwayId ?? null,
      courseId: scope.courseId ?? null,
      status: DevRevSyncStatus.PENDING,
      attempts: 0,
    });
  }

  private isUnchanged(row: DevRevSync, hash: string): boolean {
    return (
      !this.config.dryRun &&
      !!row.devrevId &&
      row.payloadHash === hash &&
      row.status === DevRevSyncStatus.SYNCED
    );
  }

  /**
   * Runs one write and records the outcome on the row. In dry-run mode the
   * placeholder ID is returned but not stored, so a later real run creates
   * the record properly.
   */
  private async recording(
    row: DevRevSync,
    hash: string,
    write: () => Promise<string | undefined>,
  ): Promise<SyncedRecord> {
    try {
      const id = await write();
      if (!id)
        throw new Error(
          `DevRev returned no id for ${row.leafType} ${row.externalId}`,
        );
      if (this.config.dryRun) {
        row.status = DevRevSyncStatus.DRY_RUN;
      } else {
        row.devrevId = id;
        row.payloadHash = hash;
        row.status = DevRevSyncStatus.SYNCED;
        row.lastSyncedAt = new Date();
      }
      row.attempts = 0;
      row.lastError = null;
      return { row: await this.syncRepository.save(row), devrevId: id };
    } catch (error) {
      // Database and unexpected errors are worth another try; DevRev says
      // for its own (schema errors and other 4xx are not).
      const retryable =
        error instanceof DevRevApiError ? error.retryable : true;
      row.status = retryable
        ? DevRevSyncStatus.FAILED
        : DevRevSyncStatus.REJECTED;
      // Waiting out a rate limit is not a failed attempt.
      if (!(error instanceof DevRevApiError && error.isRateLimited)) {
        row.attempts = (row.attempts ?? 0) + 1;
      }
      row.lastError =
        (error as Error).message?.slice(0, 2000) ?? 'unknown error';
      await this.syncRepository.save(row);
      throw error;
    }
  }
}
