import { Logger, NotFoundException } from '@nestjs/common';
import { LessonsService } from './lessons.service';

const TEST_ID = '11111111-1111-4111-8111-111111111111';
const TENANT = '22222222-2222-4222-8222-222222222222';
const ORG = '33333333-3333-4333-8333-333333333333';

/** A query builder whose chained calls all return itself; getMany resolves `rows`. */
function queryBuilder(rows: any[]) {
  const qb: any = {};
  for (const method of [
    'leftJoinAndSelect',
    'select',
    'where',
    'andWhere',
    'orderBy',
  ]) {
    qb[method] = jest.fn(() => qb);
  }
  qb.getMany = jest.fn().mockResolvedValue(rows);
  return qb;
}

const lessonRow = (over: Record<string, any> = {}) => ({
  lessonId: 'lesson-1',
  ordering: 1,
  course: {
    courseId: 'course-1',
    title: 'Leadership Foundations',
    params: { cohortId: 'cohort-1' },
  },
  module: { moduleId: 'module-1', title: 'Week 2: Self-awareness' },
  ...over,
});

describe('LessonsService.findTestContext', () => {
  let mediaRepository: { findOne: jest.Mock };
  let lessonRepository: { createQueryBuilder: jest.Mock };
  let cache: Map<string, any>;
  let cacheService: { get: jest.Mock; set: jest.Mock };
  let service: LessonsService;

  const withLessons = (rows: any[]) =>
    lessonRepository.createQueryBuilder.mockReturnValue(queryBuilder(rows));

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    mediaRepository = {
      findOne: jest.fn().mockResolvedValue({ mediaId: 'media-1' }),
    };
    lessonRepository = { createQueryBuilder: jest.fn() };
    withLessons([lessonRow()]);
    cache = new Map();
    cacheService = {
      get: jest.fn(async (key: string) => cache.get(key) ?? null),
      set: jest.fn(async (key: string, value: any) => {
        cache.set(key, value);
      }),
    };
    const cacheConfig = {
      LESSON_TEST_CONTEXT_TTL: 600,
      getLessonTestContextKey: (t: string, tn: string, o: string) =>
        `lesson:test-context:${t}:${tn}:${o}`,
    };
    service = new LessonsService(
      lessonRepository as any,
      {} as any, // courseRepository
      {} as any, // moduleRepository
      mediaRepository as any,
      {} as any, // lessonTrackRepository
      cacheService as any,
      {} as any, // configService
      cacheConfig as any,
      {} as any, // orderingService
      {} as any, // recalculateProgressQueueService
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it('returns the lesson, module, course and cohort of the test', async () => {
    expect(await service.findTestContext(TEST_ID, TENANT, ORG)).toEqual({
      testId: TEST_ID,
      lessonId: 'lesson-1',
      courseId: 'course-1',
      courseTitle: 'Leadership Foundations',
      moduleId: 'module-1',
      moduleTitle: 'Week 2: Self-awareness',
      cohortId: 'cohort-1',
      isFinalAssessment: false,
    });
    expect(mediaRepository.findOne).toHaveBeenCalledWith({
      where: expect.objectContaining({
        source: TEST_ID,
        tenantId: TENANT,
        organisationId: ORG,
      }),
    });
    expect(cacheService.set).toHaveBeenCalledWith(
      `lesson:test-context:${TEST_ID}:${TENANT}:${ORG}`,
      expect.objectContaining({ lessonId: 'lesson-1' }),
      600,
    );
  });

  it('cohortId is null when the course has no params.cohortId', async () => {
    withLessons([
      lessonRow({
        course: {
          courseId: 'course-2',
          title: 'ELP course',
          params: { pathwayId: 'pathway-1' },
        },
      }),
    ]);
    const context = await service.findTestContext(TEST_ID, TENANT, ORG);
    expect(context.cohortId).toBeNull();

    withLessons([
      lessonRow({
        course: { courseId: 'course-3', title: 'No params', params: null },
      }),
    ]);
    cache.clear();
    expect(
      (await service.findTestContext(TEST_ID, TENANT, ORG)).cohortId,
    ).toBeNull();
  });

  it('moduleId and moduleTitle are null when the lesson has no module', async () => {
    withLessons([lessonRow({ module: null })]);
    const context = await service.findTestContext(TEST_ID, TENANT, ORG);
    expect(context.moduleId).toBeNull();
    expect(context.moduleTitle).toBeNull();
  });

  it('404 Media not found when no media has the testId as source', async () => {
    mediaRepository.findOne.mockResolvedValue(null);
    const error = await service
      .findTestContext(TEST_ID, TENANT, ORG)
      .catch((e) => e);
    expect(error).toBeInstanceOf(NotFoundException);
    expect(error.message).toBe('Media not found');
    expect(lessonRepository.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('404 Lesson not found when no active lesson uses the media', async () => {
    withLessons([]);
    const error = await service
      .findTestContext(TEST_ID, TENANT, ORG)
      .catch((e) => e);
    expect(error).toBeInstanceOf(NotFoundException);
    expect(error.message).toBe('Lesson not found');
  });

  it('takes the first lesson by ordering and warns with the testId only', async () => {
    withLessons([
      lessonRow(),
      lessonRow({ lessonId: 'lesson-2', ordering: 5 }),
    ]);
    const warn = jest.spyOn(Logger.prototype, 'warn');
    expect(
      (await service.findTestContext(TEST_ID, TENANT, ORG)).lessonId,
    ).toBe('lesson-1');
    expect(warn).toHaveBeenCalledWith(
      `Test ${TEST_ID} is used by 2 active lessons; using the first by ordering`,
    );
  });

  it('serves the second call from the cache', async () => {
    const first = await service.findTestContext(TEST_ID, TENANT, ORG);
    const second = await service.findTestContext(TEST_ID, TENANT, ORG);
    expect(second).toEqual(first);
    expect(mediaRepository.findOne).toHaveBeenCalledTimes(1);
    expect(lessonRepository.createQueryBuilder).toHaveBeenCalledTimes(1);
  });
});
