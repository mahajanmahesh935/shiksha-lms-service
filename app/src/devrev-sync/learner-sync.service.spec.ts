import { Logger } from '@nestjs/common';
import { DevRevApiError } from './devrev.client';
import { ParentMissingError } from './devrev-record.service';
import { DevRevSyncConfig } from './devrev-sync.config';
import { DevRevLeafType } from './entities/devrev-sync.entity';
import { LearnerSnapshot } from './learner-source.loader';
import { LearnerSyncError, LearnerSyncService } from './learner-sync.service';
import { PathwayKeyError } from './pathway-key.resolver';

const USER = 'u-1';
const COHORT = 'c-1';

function config(env: Record<string, string> = {}): DevRevSyncConfig {
  const values: Record<string, string> = {
    DEVREV_SYNC_ENABLED: 'true',
    DEVREV_API_TOKEN: 'token',
    ...env,
  };
  return new DevRevSyncConfig({ get: (key: string) => values[key] } as any);
}

const snapshot = (over: Partial<LearnerSnapshot> = {}): LearnerSnapshot => ({
  userId: USER,
  cohorts: [
    {
      cohortId: COHORT,
      courses: [],
      quizLessons: [],
      quizAttempts: [],
      finalAssessment: null,
      finalAttempts: [],
    },
  ],
  pathways: [{ pathwayId: 'p-1', tenantId: 't-1', courses: [] }],
  ...over,
});

describe('LearnerSyncService', () => {
  let loader: { load: jest.Mock };
  let records: {
    resolveRevUser: jest.Mock;
    resolveCohort: jest.Mock;
    upsertCustomObject: jest.Mock;
    markWaiting: jest.Mock;
  };
  let pathways: { resolve: jest.Mock };

  const service = (env: Record<string, string> = {}) =>
    new LearnerSyncService(
      config(env),
      loader as any,
      records as any,
      pathways as any,
    );

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    loader = { load: jest.fn().mockResolvedValue(snapshot()) };
    records = {
      resolveRevUser: jest.fn().mockResolvedValue('don:revu'),
      resolveCohort: jest.fn().mockResolvedValue('don:coht'),
      upsertCustomObject: jest.fn().mockResolvedValue({ devrevId: 'don:x' }),
      markWaiting: jest.fn().mockResolvedValue(undefined),
    };
    pathways = {
      resolve: jest.fn().mockResolvedValue({ key: 'CAREER', name: 'Career' }),
    };
  });

  afterEach(() => jest.restoreAllMocks());

  it('writes one alp_enrollment per cohort and one elp_pathway per pathway, with references', async () => {
    const result = await service().syncLearner(USER);
    expect(result).toEqual({
      userId: USER,
      outcome: 'synced',
      enrollments: 1,
      pathways: 1,
    });

    const [enrollment, pathway] = records.upsertCustomObject.mock.calls.map(
      (c) => c[0],
    );
    expect(enrollment).toMatchObject({
      leafType: DevRevLeafType.ALP_ENROLLMENT,
      uniqueKey: `ALPE:${USER}:${COHORT}`,
      externalId: `${USER}:${COHORT}`,
      cohortId: COHORT,
      fields: expect.objectContaining({
        rev_user: 'don:revu',
        aspire_cohort: 'don:coht',
      }),
    });
    expect(pathway).toMatchObject({
      leafType: DevRevLeafType.ELP_PATHWAY,
      uniqueKey: `ELPP:${USER}:CAREER`,
      pathwayId: 'p-1',
      fields: expect.objectContaining({
        rev_user: 'don:revu',
        pathway_code: 'CAREER',
      }),
    });
    expect(pathways.resolve).toHaveBeenCalledWith('p-1', 't-1');
  });

  it('skips when sync is off or there is nothing to sync', async () => {
    expect(
      (await service({ DEVREV_SYNC_ENABLED: 'false' }).syncLearner(USER))
        .outcome,
    ).toBe('skipped');
    loader.load.mockResolvedValue(snapshot({ cohorts: [], pathways: [] }));
    expect((await service().syncLearner(USER)).reason).toBe(
      'no cohort or pathway courses to sync',
    );
    expect(records.resolveRevUser).not.toHaveBeenCalled();
  });

  it('honours the per-type switches and the cohort allowlist', async () => {
    await service({ DEVREV_SYNC_ELP_PATHWAY: 'false' }).syncLearner(USER);
    expect(records.upsertCustomObject).toHaveBeenCalledTimes(1);

    records.upsertCustomObject.mockClear();
    const result = await service({
      DEVREV_SYNC_COHORT_ALLOWLIST: 'other',
    }).syncLearner(USER);
    expect(result.outcome).toBe('skipped');
    expect(records.upsertCustomObject).not.toHaveBeenCalled();
  });

  it('marks enrollments waiting and retries when the Rev User is missing', async () => {
    records.resolveRevUser.mockRejectedValue(
      new ParentMissingError(DevRevLeafType.REV_USER, USER),
    );
    const error = await service()
      .syncLearner(USER)
      .catch((e) => e);
    expect(error).toBeInstanceOf(LearnerSyncError);
    expect(error.retryable).toBe(true);
    expect(records.markWaiting).toHaveBeenCalledWith(
      DevRevLeafType.ALP_ENROLLMENT,
      `${USER}:${COHORT}`,
      USER,
      COHORT,
      null,
      expect.stringContaining('waiting for parent'),
    );
    expect(records.upsertCustomObject).not.toHaveBeenCalled();
  });

  it('marks an enrollment waiting when its cohort is missing, and still writes the pathway', async () => {
    records.resolveCohort.mockRejectedValue(
      new ParentMissingError(DevRevLeafType.ASPIRE_COHORT, COHORT),
    );
    const error = await service()
      .syncLearner(USER)
      .catch((e) => e);
    expect(error.retryable).toBe(true);
    expect(records.markWaiting).toHaveBeenCalledTimes(1);
    expect(records.upsertCustomObject).toHaveBeenCalledTimes(1);
    expect(records.upsertCustomObject.mock.calls[0][0].leafType).toBe(
      DevRevLeafType.ELP_PATHWAY,
    );
  });

  it('retries when a pathway key cannot be found', async () => {
    pathways.resolve.mockRejectedValue(
      new PathwayKeyError('p-1', 'user service 503'),
    );
    const error = await service()
      .syncLearner(USER)
      .catch((e) => e);
    expect(error.retryable).toBe(true);
    expect(records.upsertCustomObject).toHaveBeenCalledTimes(1);
  });

  it('does not retry when every failure is a schema error', async () => {
    const schemaError = new DevRevApiError(
      'bad',
      'custom-objects.update',
      400,
      false,
      null,
      null,
      null,
      'field_not_in_schema',
    );
    records.upsertCustomObject.mockRejectedValue(schemaError);
    const error = await service()
      .syncLearner(USER)
      .catch((e) => e);
    expect(error.retryable).toBe(false);
  });

  it('passes a DevRev rate limit on to the queue', async () => {
    const limited = new DevRevApiError(
      '429',
      'custom-objects.update',
      429,
      true,
      12000,
      null,
      null,
    );
    records.upsertCustomObject.mockRejectedValue(limited);
    const error = await service()
      .syncLearner(USER)
      .catch((e) => e);
    expect(error.rateLimitedMs).toBe(12000);
  });
});
