import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThan, Not, Repository } from 'typeorm';
import { cohortKeys, revUserKeys } from './devrev-keys';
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

export interface CustomObjectUpsert {
  leafType: DevRevLeafType;
  uniqueKey: string;
  /** Our key, stored in DevRevSync and sent as tnt__external_id. */
  externalId: string;
  /** Sent only when the LMS creates the record; the user service owns it after that. */
  title: string;
  fields: FieldMap;
  userId: string;
  cohortId?: string | null;
  pathwayId?: string | null;
}

/** A record written (or found) in DevRev: its row and DevRev ID. */
export interface SyncedRecord {
  row: DevRevSync;
  /** The DevRev ID; a placeholder in dry-run, which never stores IDs. */
  devrevId: string;
}

/**
 * A record's parent isn't in DevRev and DEVREV_SYNC_CREATE_PARENTS is off.
 * Retryable: the user service's own sync is expected to create it.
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
 * are found by external_ref.
 *
 * The LMS shares alp_enrollment and elp_pathway records with the user
 * service, each writing its own fields. An update sends only the LMS fields,
 * which DevRev merges into the record; the title is left alone.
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
   * Create or update one custom object by unique_key. A conflicting create
   * means the record exists (usually created by the user service): it is
   * found by tnt__external_id and updated.
   */
  async upsertCustomObject(input: CustomObjectUpsert): Promise<SyncedRecord> {
    const row = await this.findOrNewRow(
      input.leafType,
      input.externalId,
      input.userId,
      input.cohortId ?? null,
      input.pathwayId ?? null,
    );
    row.uniqueKey = input.uniqueKey;

    const customFields = toCustomFields(input.fields);
    const hash = payloadHash({ customFields });
    if (this.isUnchanged(row, hash)) return { row, devrevId: row.devrevId! };

    const update = async (id: string) => {
      await this.client.post('custom-objects.update', {
        id,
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

      // The user service usually creates the record first; look before creating.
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
      // Created by the user service in the meantime.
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
        null,
        found,
      );
      return found;
    }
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
      null,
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

    const found = await this.findCustomObjectId(
      DevRevLeafType.ASPIRE_COHORT,
      keys.externalId,
    );
    if (found) {
      await this.rememberId(
        row,
        DevRevLeafType.ASPIRE_COHORT,
        keys.externalId,
        NO_USER_ID,
        cohortId,
        found,
      );
      return found;
    }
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
    await this.rememberId(
      row,
      DevRevLeafType.ASPIRE_COHORT,
      keys.externalId,
      NO_USER_ID,
      cohortId,
      created,
    );
    this.logger.log(`aspire_cohort ${cohortId}: created with key fields only`);
    return created;
  }

  /** Records that a record could not be written yet, for /status and retry-failed. */
  async markWaiting(
    leafType: DevRevLeafType,
    externalId: string,
    userId: string,
    cohortId: string | null,
    pathwayId: string | null,
    reason: string,
  ): Promise<void> {
    const row = await this.findOrNewRow(
      leafType,
      externalId,
      userId,
      cohortId,
      pathwayId,
    );
    row.status = DevRevSyncStatus.FAILED;
    row.attempts = (row.attempts ?? 0) + 1;
    row.lastError = reason.slice(0, 2000);
    await this.syncRepository.save(row);
  }

  /** Mark these learners' records so the next sync re-sends them in full. */
  async markForResync(userIds: string[]): Promise<number> {
    if (userIds.length === 0) return 0;
    let affected = 0;
    for (let i = 0; i < userIds.length; i += 1000) {
      const result = await this.syncRepository.update(
        {
          userId: In(userIds.slice(i, i + 1000)),
          leafType: In([
            DevRevLeafType.ALP_ENROLLMENT,
            DevRevLeafType.ELP_PATHWAY,
          ]),
        },
        { payloadHash: null, status: DevRevSyncStatus.PENDING },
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
    cohortId: string | null,
    devrevId: string,
  ): Promise<void> {
    if (this.config.dryRun) return;
    const target =
      row ??
      (await this.findOrNewRow(leafType, externalId, userId, cohortId, null));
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
    cohortId: string | null,
    pathwayId: string | null,
  ): Promise<DevRevSync> {
    const existing = await this.findRow(leafType, externalId);
    if (existing) {
      existing.cohortId = cohortId ?? existing.cohortId;
      existing.pathwayId = pathwayId ?? existing.pathwayId;
      return existing;
    }
    return this.syncRepository.create({
      leafType,
      externalId,
      userId,
      cohortId,
      pathwayId,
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
