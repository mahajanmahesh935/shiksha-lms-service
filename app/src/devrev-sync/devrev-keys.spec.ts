import {
  cohortKeys,
  courseKeys,
  courseTrackKeys,
  revUserKeys,
} from './devrev-keys';

const USER_ID = '6f1c2a3b-0000-4000-8000-000000000001';
const COURSE_ID = 'c0000000-0000-4000-8000-000000000003';

/**
 * Keys can't change once records exist in DevRev: a changed key creates a
 * second record instead of updating the first. These pin them.
 */
describe('devrev keys', () => {
  it('Rev User is found by external_ref and has no unique_key', () => {
    expect(revUserKeys(USER_ID)).toEqual({
      externalId: USER_ID,
      uniqueKey: null,
    });
  });

  it('aspire_cohort is COHT:{cohortId}, as in the user service', () => {
    const cohortId = 'c0000000-0000-4000-8000-000000000002';
    expect(cohortKeys(cohortId)).toEqual({
      externalId: cohortId,
      uniqueKey: `COHT:${cohortId}`,
    });
  });

  it('aspire_course is CRSE:{courseId}', () => {
    expect(courseKeys(COURSE_ID)).toEqual({
      externalId: COURSE_ID,
      uniqueKey: `CRSE:${COURSE_ID}`,
    });
  });

  it('aspire_course_track is CRST:{userId}:{courseId}', () => {
    expect(courseTrackKeys(USER_ID, COURSE_ID)).toEqual({
      externalId: `${USER_ID}:${COURSE_ID}`,
      uniqueKey: `CRST:${USER_ID}:${COURSE_ID}`,
    });
  });
});
