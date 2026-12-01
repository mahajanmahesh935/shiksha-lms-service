import { DevRevLeafType } from './entities/devrev-sync.entity';

/**
 * DevRev keys. These MUST match user-microservice/src/devrev-sync/devrev-keys.ts
 * exactly: the user service and the LMS write different fields of the same
 * alp_enrollment and elp_pathway records, and find them by these keys. Parts
 * are IDs, never names. Keys can't change once records exist.
 */
export interface DevRevKeys {
  /** Our key, stored in DevRevSync.externalId and sent as tnt__external_id. */
  externalId: string;
  /** DevRev unique_key; null for the Rev User, which is found by external_ref. */
  uniqueKey: string | null;
}

const UNIQUE_KEY_PREFIX: Record<DevRevLeafType, string | null> = {
  [DevRevLeafType.REV_USER]: null,
  [DevRevLeafType.ASPIRE_COHORT]: 'COHT',
  [DevRevLeafType.ALP_ENROLLMENT]: 'ALPE',
  [DevRevLeafType.ELP_PATHWAY]: 'ELPP',
};

export function devrevKeys(
  leafType: DevRevLeafType,
  ...parts: string[]
): DevRevKeys {
  const externalId = parts.join(':');
  const prefix = UNIQUE_KEY_PREFIX[leafType];
  return { externalId, uniqueKey: prefix ? `${prefix}:${externalId}` : null };
}

/** Keys of a custom object, which always has a unique_key. */
export interface CustomObjectKeys {
  externalId: string;
  uniqueKey: string;
}

const customObjectKeys = (
  leafType: DevRevLeafType,
  ...parts: string[]
): CustomObjectKeys => devrevKeys(leafType, ...parts) as CustomObjectKeys;

/** Rev User: external_ref = userId. */
export const revUserKeys = (userId: string) =>
  devrevKeys(DevRevLeafType.REV_USER, userId);

/** COHT:{cohortId}; external_id = cohort_id = cohortId (course.params.cohortId). */
export const cohortKeys = (cohortId: string) =>
  customObjectKeys(DevRevLeafType.ASPIRE_COHORT, cohortId);

/** ALPE:{userId}:{cohortId} */
export const enrollmentKeys = (userId: string, cohortId: string) =>
  customObjectKeys(DevRevLeafType.ALP_ENROLLMENT, userId, cohortId);

/** ELPP:{userId}:{pathways.key} */
export const pathwayKeys = (userId: string, pathwayKey: string) =>
  customObjectKeys(DevRevLeafType.ELP_PATHWAY, userId, pathwayKey);
