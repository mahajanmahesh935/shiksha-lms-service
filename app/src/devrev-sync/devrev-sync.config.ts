import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * Every DevRev sync setting, read once from the environment. Same variable
 * names and defaults as the user service, so one set of values configures
 * both. See README.md in this folder.
 *
 * Sync is OFF unless DEVREV_SYNC_ENABLED=true. Each record type has its own
 * switch, so one can be turned off in production without a deploy.
 */
@Injectable()
export class DevRevSyncConfig {
  readonly enabled: boolean;
  readonly dryRun: boolean;
  readonly syncAlpEnrollment: boolean;
  readonly syncElpPathway: boolean;
  /**
   * A record whose parent (Rev User, aspire_cohort) isn't in DevRev yet may
   * create the parent with key fields only. Off by default here: both parents
   * belong to the user service, so the LMS record waits and is retried.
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

  /** final_assessment_passed when the lesson has no passingMarks (schema: 60%). */
  readonly finalAssessmentPassPercent: number;

  /** user-service base URL and token, to turn a pathwayId into pathways.key. */
  readonly userServiceUrl: string;
  readonly userServiceToken: string;
  /**
   * pathwayId -> pathways.key, used before asking the user service. For
   * environments where the LMS can't reach it, or to pin a key.
   */
  readonly pathwayKeyMap: Record<string, string>;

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
    this.syncAlpEnrollment = flag('DEVREV_SYNC_ALP_ENROLLMENT', true);
    this.syncElpPathway = flag('DEVREV_SYNC_ELP_PATHWAY', true);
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
    this.finalAssessmentPassPercent = int(
      'DEVREV_FINAL_ASSESSMENT_PASS_PERCENT',
      60,
    );

    this.userServiceUrl = get('USER_SERVICE_URL').replace(/\/+$/, '');
    this.userServiceToken = get('USER_SERVICE_ACCESS_TOKEN');
    this.pathwayKeyMap = this.parsePathwayKeyMap(get('DEVREV_PATHWAY_KEY_MAP'));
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

  /** DEVREV_PATHWAY_KEY_MAP, e.g. {"<pathwayId>": "ENTREPRENEURSHIP"}. */
  private parsePathwayKeyMap(raw: string): Record<string, string> {
    if (!raw) return {};
    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.warnings.push(
        'DEVREV_PATHWAY_KEY_MAP is not a JSON object; pathway keys come from the user service only',
      );
      return {};
    }
    const map: Record<string, string> = {};
    for (const [pathwayId, key] of Object.entries(parsed)) {
      if (typeof key === 'string' && key.trim()) {
        map[pathwayId] = key.trim();
      } else {
        this.warnings.push(
          `DEVREV_PATHWAY_KEY_MAP: "${pathwayId}" has no key; ignored`,
        );
      }
    }
    return map;
  }
}
