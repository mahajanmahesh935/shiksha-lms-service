import {
  cohortKeys,
  enrollmentKeys,
  pathwayKeys,
  revUserKeys,
} from './devrev-keys';

/**
 * The keys are shared with the user service (user-microservice/src/devrev-sync/devrev-keys.ts):
 * both services write the same alp_enrollment and elp_pathway records. If one
 * of these changes, the two services split each record in two.
 */
describe('devrev keys (must match the user service)', () => {
  const user = 'u-1';

  it('Rev User is found by external_ref and has no unique_key', () => {
    expect(revUserKeys(user)).toEqual({ externalId: user, uniqueKey: null });
  });

  it('aspire_cohort is COHT:{cohortId}', () => {
    expect(cohortKeys('c-1')).toEqual({
      externalId: 'c-1',
      uniqueKey: 'COHT:c-1',
    });
  });

  it('alp_enrollment is ALPE:{userId}:{cohortId}', () => {
    expect(enrollmentKeys(user, 'c-1')).toEqual({
      externalId: 'u-1:c-1',
      uniqueKey: 'ALPE:u-1:c-1',
    });
  });

  it('elp_pathway is ELPP:{userId}:{pathways.key}', () => {
    expect(pathwayKeys(user, 'CAREER_READINESS')).toEqual({
      externalId: 'u-1:CAREER_READINESS',
      uniqueKey: 'ELPP:u-1:CAREER_READINESS',
    });
  });
});
