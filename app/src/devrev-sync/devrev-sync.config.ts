import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * Every DevRev sync setting, read once from the environment. Same variable
 * names and defaults as the user service, so one set of values configures
 * both. See README.md in this folder.
 *
 * Sync is OFF unless DEVREV_SYNC_ENABLED=true.
 */
@Injectable()
export class DevRevSyncConfig {
  readonly enabled: boolean;
  readonly dryRun: boolean;
  /**
   * A course_track whose Rev User isn't in DevRev yet may create the Rev User
   * with key fields only. Off by default: the Rev User belongs to the user
   * service, so the course_track waits and is retried. (A missing course
   * record is always created: the LMS owns it.)
   */
  readonly createParents: boolean;

  readonly baseUrl: string;
  readonly token: string;

  readonly concurrency: number;
  readonly ratePerSecond: number;
  readonly maxAttempts: number;
  readonly debounceMs: number;
  readonly requestTimeoutMs: number;

  /** Cohort IDs to sync during a phased rollout. Empty = all cohorts. */
  readonly cohortAllowlist: Set<string>;

  /** Problems found while reading the environment; logged once at startup. */
  readonly warnings: string[] = [];

  constructor(configService: ConfigService) {
    const get = (key: string, fallback = ''): string =>
      (configService.get<string>(key) ?? fallback).toString().trim();
    const flag = (key: string, fallback: boolean): boolean => {
      const value = get(key).toLowerCase();
      return value === '' ? fallback : value === 'true';
    };
    const int = (key: string, fallback: number): number => {
      const value = Number(get(key));
      return Number.isFinite(value) && value > 0 ? value : fallback;
    };
    const list = (key: string): Set<string> =>
      new Set(
        get(key)
          .split(',')
          .map((v) => v.trim())
          .filter(Boolean),
      );

    this.enabled = flag('DEVREV_SYNC_ENABLED', false);
    this.dryRun = flag('DEVREV_SYNC_DRY_RUN', false);
    this.createParents = flag('DEVREV_SYNC_CREATE_PARENTS', false);

    this.baseUrl = get('DEVREV_BASE_URL', 'https://api.devrev.ai').replace(
      /\/+$/,
      '',
    );
    this.token = get('DEVREV_API_TOKEN') || get('DEVREV_TOKEN');

    this.concurrency = int('DEVREV_SYNC_CONCURRENCY', 2);
    this.ratePerSecond = int('DEVREV_SYNC_RATE_PER_SEC', 5);
    this.maxAttempts = int('DEVREV_SYNC_MAX_ATTEMPTS', 5);
    this.debounceMs = int('DEVREV_SYNC_DEBOUNCE_MS', 30000);
    this.requestTimeoutMs = int('DEVREV_SYNC_TIMEOUT_MS', 15000);

    this.cohortAllowlist = list('DEVREV_SYNC_COHORT_ALLOWLIST');
  }

  /** True when the worker can run: enabled, and either dry-run or a token is set. */
  get canRun(): boolean {
    return this.enabled && (this.dryRun || this.token.length > 0);
  }

  isCohortAllowed(cohortId: string): boolean {
    return (
      this.cohortAllowlist.size === 0 || this.cohortAllowlist.has(cohortId)
    );
  }

  /**
   * Whether a course goes to DevRev. While a cohort allowlist is set, only
   * that cohort's courses do: ELP (pathway) courses have no cohort, so they
   * wait until the allowlist is cleared.
   */
  isCourseAllowed(course: { cohortId: string | null }): boolean {
    if (this.cohortAllowlist.size === 0) return true;
    return !!course.cohortId && this.cohortAllowlist.has(course.cohortId);
  }
}
