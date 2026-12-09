import { DevRevLeafType } from './entities/devrev-sync.entity';

/**
 * DevRev keys. Parts are IDs, never names, and keys can't change once
 * records exist. The Rev User, aspire_cohort and alp_enrollment keys MUST match
 * user-microservice/src/devrev-sync/devrev-keys.ts: the user service creates
 * those records and the LMS finds them by these keys.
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
  [DevRevLeafType.EVENT_ATTENDANCE]: 'EVNT',
  [DevRevLeafType.COURSE]: 'CRSE',
  [DevRevLeafType.COURSE_TRACK]: 'CRST',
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

/** ALPE:{userId}:{cohortId}, created by the user service; the LMS only looks it up. */
export const enrollmentKeys = (userId: string, cohortId: string) =>
  customObjectKeys(DevRevLeafType.ALP_ENROLLMENT, userId, cohortId);

/** EVNT:{userId}:{eventId}; eventId = the event lesson's media.source. */
export const eventAttendanceKeys = (userId: string, eventId: string) =>
  customObjectKeys(DevRevLeafType.EVENT_ATTENDANCE, userId, eventId);

/** CRSE:{courseId}; external_id = course_id = courseId. */
export const courseKeys = (courseId: string) =>
  customObjectKeys(DevRevLeafType.COURSE, courseId);

/** CRST:{userId}:{courseId} */
export const courseTrackKeys = (userId: string, courseId: string) =>
  customObjectKeys(DevRevLeafType.COURSE_TRACK, userId, courseId);
