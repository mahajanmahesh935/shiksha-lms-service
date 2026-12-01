import { Injectable, Logger } from '@nestjs/common';
import { DevRevApiError } from './devrev.client';
import { enrollmentKeys, pathwayKeys } from './devrev-keys';
import {
  DevRevRecordService,
  ParentMissingError,
} from './devrev-record.service';
import { DevRevSyncConfig } from './devrev-sync.config';
import { DevRevLeafType } from './entities/devrev-sync.entity';
import { LearnerSourceLoader } from './learner-source.loader';
import {
  buildAlpEnrollment,
  buildElpPathway,
  enrollmentTitle,
  pathwayTitle,
} from './lms-payloads';
import { PathwayKeyError, PathwayKeyResolver } from './pathway-key.resolver';

export interface LearnerSyncResult {
  userId: string;
  outcome: 'synced' | 'skipped';
  reason?: string;
  enrollments: number;
  pathways: number;
}

/**
 * Error thrown after a partial sync so the job is retried. `retryable` is
 * false only when every failure was one retrying can't fix (schema errors,
 * other 4xx). `rateLimitedMs` is set when DevRev answered 429: the job then
 * waits that long without using up an attempt.
 */
export class LearnerSyncError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly retryAfterMs: number | null,
    readonly rateLimitedMs: number | null = null,
  ) {
    super(message);
    this.name = 'LearnerSyncError';
  }
}

/**
 * Syncs one learner's LMS data: one alp_enrollment per cohort and one
 * elp_pathway per pathway the learner has courses in. Each carries the
 * DevRev IDs of its parents (rev_user, aspire_cohort), which the user
 * service owns; a record is never written without them. Reads current state
 * every time, so repeated or late jobs converge on the same result.
 */
@Injectable()
export class LearnerSyncService {
  private readonly logger = new Logger('DevRevSync');

  constructor(
    private readonly config: DevRevSyncConfig,
    private readonly loader: LearnerSourceLoader,
    private readonly records: DevRevRecordService,
    private readonly pathways: PathwayKeyResolver,
  ) {}

  async syncLearner(userId: string): Promise<LearnerSyncResult> {
    const skipped = (reason: string): LearnerSyncResult => ({
      userId,
      outcome: 'skipped',
      reason,
      enrollments: 0,
      pathways: 0,
    });

    if (!this.config.canRun) return skipped('sync disabled');

    const snapshot = await this.loader.load(userId);
    const cohorts = this.config.syncAlpEnrollment
      ? snapshot.cohorts.filter((c) => this.config.isCohortAllowed(c.cohortId))
      : [];
    // ELP is not cohort-based, so a cohort allowlist (phased rollout) holds
    // pathways back too.
    const pathways =
      this.config.syncElpPathway && this.config.cohortAllowlist.size === 0
        ? snapshot.pathways
        : [];
    if (cohorts.length === 0 && pathways.length === 0) {
      return skipped('no cohort or pathway courses to sync');
    }

    // Every record references the Rev User.
    let revUserId: string;
    try {
      revUserId = await this.records.resolveRevUser(userId);
    } catch (error) {
      if (error instanceof ParentMissingError) {
        for (const cohort of cohorts) {
          await this.records.markWaiting(
            DevRevLeafType.ALP_ENROLLMENT,
            enrollmentKeys(userId, cohort.cohortId).externalId,
            userId,
            cohort.cohortId,
            null,
            `waiting for parent: ${error.message}`,
          );
        }
      }
      throw this.combine(userId, [error]);
    }

    const failures: unknown[] = [];

    for (const cohort of cohorts) {
      const keys = enrollmentKeys(userId, cohort.cohortId);
      try {
        const cohortDevrevId = await this.records.resolveCohort(
          cohort.cohortId,
        );
        await this.records.upsertCustomObject({
          leafType: DevRevLeafType.ALP_ENROLLMENT,
          uniqueKey: keys.uniqueKey,
          externalId: keys.externalId,
          title: enrollmentTitle(userId, cohort.cohortId),
          fields: buildAlpEnrollment(
            userId,
            cohort,
            { revUserId, cohortId: cohortDevrevId },
            this.config.finalAssessmentPassPercent,
          ),
          userId,
          cohortId: cohort.cohortId,
        });
      } catch (error) {
        if (error instanceof ParentMissingError) {
          await this.records.markWaiting(
            DevRevLeafType.ALP_ENROLLMENT,
            keys.externalId,
            userId,
            cohort.cohortId,
            null,
            `waiting for parent: ${error.message}`,
          );
        }
        failures.push(error);
      }
    }

    for (const pathway of pathways) {
      try {
        const info = await this.pathways.resolve(
          pathway.pathwayId,
          pathway.tenantId,
        );
        const keys = pathwayKeys(userId, info.key);
        await this.records.upsertCustomObject({
          leafType: DevRevLeafType.ELP_PATHWAY,
          uniqueKey: keys.uniqueKey,
          externalId: keys.externalId,
          title: pathwayTitle(userId, info.name),
          fields: buildElpPathway(userId, info.key, pathway, { revUserId }),
          userId,
          pathwayId: pathway.pathwayId,
        });
      } catch (error) {
        if (error instanceof PathwayKeyError) {
          this.logger.warn(`learner ${userId}: ${error.message}`);
        }
        failures.push(error);
      }
    }

    if (failures.length > 0) throw this.combine(userId, failures);

    this.logger.log(
      `learner ${userId} synced: enrollments=${cohorts.length}, pathways=${pathways.length}`,
    );
    return {
      userId,
      outcome: 'synced',
      enrollments: cohorts.length,
      pathways: pathways.length,
    };
  }

  private combine(userId: string, failures: unknown[]): LearnerSyncError {
    const apiErrors = failures.filter(
      (f): f is DevRevApiError => f instanceof DevRevApiError,
    );
    const retryable =
      apiErrors.length < failures.length || apiErrors.some((e) => e.retryable);
    const retryAfterMs = apiErrors.reduce<number | null>(
      (max, e) =>
        e.retryAfterMs && e.retryAfterMs > (max ?? 0) ? e.retryAfterMs : max,
      null,
    );
    const rateLimited = apiErrors.some((e) => e.isRateLimited);
    const messages = failures.map((f) => (f as Error)?.message ?? String(f));
    return new LearnerSyncError(
      `learner ${userId}: ${failures.length} record(s) failed: ${messages.join('; ')}`,
      retryable,
      retryAfterMs,
      rateLimited ? retryAfterMs : null,
    );
  }
}
