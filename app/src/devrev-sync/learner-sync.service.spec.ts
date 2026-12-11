import { Logger } from '@nestjs/common';
import { DevRevApiError } from './devrev.client';
import { ParentMissingError } from './devrev-record.service';
import { DevRevSyncConfig } from './devrev-sync.config';
import { DevRevLeafType, NO_USER_ID } from './entities/devrev-sync.entity';
import { LearnerCourse, LearnerSnapshot } from './learner-source.loader';
import { LearnerSyncError, LearnerSyncService } from './learner-sync.service';
import { CourseSource, EventAttendanceSource } from './lms-payloads';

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

const courseSource = (
  courseId: string,
  link: { cohortId?: string; pathwayId?: string },
  active = true,
): CourseSource => ({
  courseId,
  title: `Course ${courseId}`,
  active,
  cohortId: link.cohortId ?? null,
  pathwayId: link.pathwayId ?? null,
  totalLessons: 4,
  ordering: 1,
  startDatetime: null,
  endDatetime: null,
});

const item = (
  courseId: string,
  link: { cohortId?: string; pathwayId?: string },
): LearnerCourse => ({
  course: courseSource(courseId, link),
  track: {
    userId: USER,
    courseId,
    enrolledAt: null,
    status: 'incomplete',
    noOfLessons: 4,
    completedLessons: 1,
    startDatetime: null,
    endDatetime: null,
    lastAccessedDate: null,
    lastLessonActivityAt: null,
    certificateIssued: false,
  },
});

const snapshot = (
  courses: LearnerCourse[] = [
    item('alp-course', { cohortId: COHORT }),
    item('elp-course', { pathwayId: 'p-1' }),
  ],
  events: EventAttendanceSource[] = [],
): LearnerSnapshot => ({ userId: USER, courses, events });

const attended = (
  eventId: string,
  courseId: string,
  timeSpentSeconds: number | null = 3600,
): EventAttendanceSource => ({
  userId: USER,
  eventId,
  lessonTitle: `Event ${eventId}`,
  courseId,
  timeSpentSeconds,
});

const unavailable = () =>
  new DevRevApiError(
    'down',
    'custom-objects.create',
    503,
    true,
    null,
    null,
    null,
  );

describe('LearnerSyncService', () => {
  let loader: { load: jest.Mock; loadCourse: jest.Mock };
  let records: {
    resolveRevUser: jest.Mock;
    resolveCohort: jest.Mock;
    upsertCustomObject: jest.Mock;
    markWaiting: jest.Mock;
    wasSynced: jest.Mock;
    findEnrollment: jest.Mock;
  };

  const service = (env: Record<string, string> = {}) =>
    new LearnerSyncService(config(env), loader as any, records as any);
  const upserts = () => records.upsertCustomObject.mock.calls.map((c) => c[0]);

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    loader = {
      load: jest.fn().mockResolvedValue(snapshot()),
      loadCourse: jest.fn(),
    };
    records = {
      resolveRevUser: jest.fn().mockResolvedValue('don:revu'),
      resolveCohort: jest.fn().mockResolvedValue('don:coht'),
      upsertCustomObject: jest.fn(async (input) => ({
        devrevId: `don:${input.leafType}:${input.externalId}`,
      })),
      markWaiting: jest.fn().mockResolvedValue(undefined),
      wasSynced: jest.fn().mockResolvedValue(false),
      findEnrollment: jest.fn().mockResolvedValue('don:alpe'),
    };
  });

  afterEach(() => jest.restoreAllMocks());

  describe('syncLearner', () => {
    it('writes each course before its track, with Rev User, course and cohort references', async () => {
      const result = await service().syncLearner(USER);
      expect(result).toEqual({
        userId: USER,
        outcome: 'synced',
        courses: 2,
        courseTracks: 2,
        events: 0,
      });
      expect(upserts().map((u) => `${u.leafType} ${u.externalId}`)).toEqual([
        'aspire_course alp-course',
        'aspire_course elp-course',
        `aspire_course_track ${USER}:alp-course`,
        `aspire_course_track ${USER}:elp-course`,
      ]);

      const [alpCourse, elpCourse, alpTrack, elpTrack] = upserts();
      expect(alpCourse).toMatchObject({
        uniqueKey: 'CRSE:alp-course',
        userId: NO_USER_ID,
        cohortId: COHORT,
        courseId: 'alp-course',
        title: 'Course alp-course',
      });
      expect(alpCourse.fields).toMatchObject({
        program: 'ALP',
        status: 'Active',
        aspire_cohort: 'don:coht',
        total_lessons: 4,
      });
      expect(elpCourse.fields.aspire_cohort).toBeUndefined();
      expect(alpTrack).toMatchObject({
        uniqueKey: `CRST:${USER}:alp-course`,
        userId: USER,
        courseId: 'alp-course',
      });
      expect(alpTrack.fields).toMatchObject({
        rev_user: 'don:revu',
        course: 'don:aspire_course:alp-course',
        aspire_cohort: 'don:coht',
        progress: 25,
      });
      expect(elpTrack.fields.aspire_cohort).toBeUndefined();
      // ELP courses have no cohort to look up.
      expect(records.resolveCohort).toHaveBeenCalledTimes(1);
    });

    it('looks each cohort up once per job', async () => {
      loader.load.mockResolvedValue(
        snapshot([
          item('a', { cohortId: COHORT }),
          item('b', { cohortId: COHORT }),
        ]),
      );
      await service().syncLearner(USER);
      expect(records.resolveCohort).toHaveBeenCalledTimes(1);
    });

    it('skips when sync is off or there is nothing to sync', async () => {
      expect(
        (await service({ DEVREV_SYNC_ENABLED: 'false' }).syncLearner(USER))
          .outcome,
      ).toBe('skipped');
      loader.load.mockResolvedValue(snapshot([]));
      expect((await service().syncLearner(USER)).outcome).toBe('skipped');
      expect(records.upsertCustomObject).not.toHaveBeenCalled();
    });

    it('with a cohort allowlist, syncs only that cohort and holds pathway courses back', async () => {
      loader.load.mockResolvedValue(
        snapshot([
          item('alp-course', { cohortId: COHORT }),
          item('other-cohort', { cohortId: 'c-2' }),
          item('elp-course', { pathwayId: 'p-1' }),
        ]),
      );
      await service({ DEVREV_SYNC_COHORT_ALLOWLIST: COHORT }).syncLearner(USER);
      expect(upserts().map((u) => u.externalId)).toEqual([
        'alp-course',
        `${USER}:alp-course`,
      ]);
    });

    it('still writes the courses when the Rev User is missing, then skips the learner without a FAILED row', async () => {
      records.resolveRevUser.mockRejectedValue(
        new ParentMissingError(DevRevLeafType.REV_USER, USER),
      );
      const result = await service().syncLearner(USER);
      expect(result.outcome).toBe('skipped');
      expect(result.reason).toContain('rev_user u-1 is not in DevRev yet');
      expect(result.courses).toBe(2);
      expect(upserts().map((u) => u.leafType)).toEqual([
        'aspire_course',
        'aspire_course',
      ]);
      expect(records.markWaiting).not.toHaveBeenCalled();
    });

    it('a missing cohort holds back that course and its track only', async () => {
      records.resolveCohort.mockRejectedValue(
        new ParentMissingError(DevRevLeafType.ASPIRE_COHORT, COHORT),
      );
      const result = await service().syncLearner(USER);
      expect(result.outcome).toBe('skipped');
      expect(result.reason).toContain('aspire_cohort c-1 is not in DevRev yet');
      expect(upserts().map((u) => u.externalId)).toEqual([
        'elp-course',
        `${USER}:elp-course`,
      ]);
      expect(records.markWaiting).not.toHaveBeenCalled();
    });

    it('skips the track of a course that failed, writes the rest, then fails the job', async () => {
      records.upsertCustomObject.mockImplementation(async (input) => {
        if (input.externalId === 'alp-course') throw unavailable();
        return { devrevId: `don:${input.externalId}` };
      });
      const error = await service()
        .syncLearner(USER)
        .catch((e) => e);
      expect(error).toBeInstanceOf(LearnerSyncError);
      expect(error.retryable).toBe(true);
      expect(upserts().map((u) => u.externalId)).toEqual([
        'alp-course',
        'elp-course',
        `${USER}:elp-course`,
      ]);
    });

    it('still retries a real DevRev failure when the Rev User is also missing', async () => {
      records.resolveRevUser.mockRejectedValue(
        new ParentMissingError(DevRevLeafType.REV_USER, USER),
      );
      records.upsertCustomObject.mockImplementation(async (input) => {
        if (input.externalId === 'alp-course') throw unavailable();
        return { devrevId: `don:${input.externalId}` };
      });
      const error = await service()
        .syncLearner(USER)
        .catch((e) => e);
      expect(error).toBeInstanceOf(LearnerSyncError);
      expect(error.retryable).toBe(true);
    });

    it('is not retryable when every failure is a schema error', async () => {
      records.upsertCustomObject.mockRejectedValue(
        new DevRevApiError(
          'bad',
          'custom-objects.create',
          400,
          false,
          null,
          null,
          null,
          'field_not_in_schema',
        ),
      );
      const error = await service()
        .syncLearner(USER)
        .catch((e) => e);
      expect(error.retryable).toBe(false);
      // A schema error won't fix itself: no waiting row for retry-failed.
      expect(records.markWaiting).not.toHaveBeenCalled();
    });

    it('passes a 429 wait through so the job is delayed without using an attempt', async () => {
      records.upsertCustomObject.mockRejectedValue(
        new DevRevApiError(
          'slow down',
          'custom-objects.update',
          429,
          true,
          12000,
          null,
          null,
        ),
      );
      const error = await service()
        .syncLearner(USER)
        .catch((e) => e);
      expect(error.rateLimitedMs).toBe(12000);
    });
  });

  describe('event attendance', () => {
    const withEvents = (events: EventAttendanceSource[]) =>
      loader.load.mockResolvedValue(
        snapshot(
          [
            item('alp-course', { cohortId: COHORT }),
            item('elp-course', { pathwayId: 'p-1' }),
          ],
          events,
        ),
      );

    it('writes an Attended record per attended event, after the courses and tracks', async () => {
      withEvents([
        attended('ev-1', 'alp-course'),
        attended('ev-2', 'elp-course'),
      ]);
      const result = await service().syncLearner(USER);
      expect(result.events).toBe(2);
      const events = upserts().filter(
        (u) => u.leafType === DevRevLeafType.EVENT_ATTENDANCE,
      );
      expect(events.map((u) => u.uniqueKey)).toEqual([
        `EVNT:${USER}:ev-1`,
        `EVNT:${USER}:ev-2`,
      ]);
      expect(events[0].fields).toMatchObject({
        rev_user: 'don:revu',
        program: 'ALP',
        aspire_cohort: 'don:coht',
        alp_enrollment: 'don:alpe',
        event_id: 'ev-1',
        attendance_status: 'Attended',
        attended_minutes: 60,
      });
      expect(events[1].fields).toMatchObject({ program: 'ELP' });
      expect(events[1].fields.aspire_cohort).toBeUndefined();
      expect(events[1].fields.alp_enrollment).toBeUndefined();
      expect(records.findEnrollment).toHaveBeenCalledTimes(1);
      expect(records.findEnrollment).toHaveBeenCalledWith(USER, COHORT);
    });

    it('still writes the record when the alp_enrollment is not in DevRev', async () => {
      withEvents([attended('ev-1', 'alp-course')]);
      records.findEnrollment.mockResolvedValue(undefined);
      await service().syncLearner(USER);
      const event = upserts().find(
        (u) => u.leafType === DevRevLeafType.EVENT_ATTENDANCE,
      );
      expect(event.fields.alp_enrollment).toBeUndefined();
      expect(event.fields.aspire_cohort).toBe('don:coht');
    });

    it('waits with the rest when the Rev User is missing', async () => {
      withEvents([attended('ev-1', 'alp-course')]);
      records.resolveRevUser.mockRejectedValue(
        new ParentMissingError(DevRevLeafType.REV_USER, USER),
      );
      await service()
        .syncLearner(USER)
        .catch(() => undefined);
      expect(
        upserts().some((u) => u.leafType === DevRevLeafType.EVENT_ATTENDANCE),
      ).toBe(false);
    });

    it('skips events of a course held back by the cohort allowlist', async () => {
      withEvents([attended('ev-2', 'elp-course')]);
      await service({ DEVREV_SYNC_COHORT_ALLOWLIST: COHORT }).syncLearner(USER);
      expect(
        upserts().some((u) => u.leafType === DevRevLeafType.EVENT_ATTENDANCE),
      ).toBe(false);
    });
  });

  describe('syncCourse', () => {
    it('writes an Active course with its cohort', async () => {
      loader.loadCourse.mockResolvedValue(
        courseSource('alp-course', { cohortId: COHORT }),
      );
      expect(await service().syncCourse('alp-course')).toEqual({
        courseId: 'alp-course',
        outcome: 'synced',
      });
      expect(upserts()).toHaveLength(1);
      expect(upserts()[0].fields).toMatchObject({
        status: 'Active',
        aspire_cohort: 'don:coht',
      });
    });

    it('marks a synced course Unpublished once it is unpublished or deleted', async () => {
      loader.loadCourse.mockResolvedValue(
        courseSource('alp-course', { cohortId: COHORT }, false),
      );
      records.wasSynced.mockResolvedValue(true);
      await service().syncCourse('alp-course');
      expect(upserts()[0].fields.status).toBe('Unpublished');
    });

    it('leaves out an unpublished course that was never synced', async () => {
      loader.loadCourse.mockResolvedValue(
        courseSource('draft', { cohortId: COHORT }, false),
      );
      expect((await service().syncCourse('draft')).outcome).toBe('skipped');
      expect(records.upsertCustomObject).not.toHaveBeenCalled();
    });

    it('skips courses outside any cohort or pathway, and outside the allowlist', async () => {
      loader.loadCourse.mockResolvedValue(null);
      expect((await service().syncCourse('x')).outcome).toBe('skipped');
      loader.loadCourse.mockResolvedValue(
        courseSource('elp-course', { pathwayId: 'p-1' }),
      );
      expect(
        (
          await service({ DEVREV_SYNC_COHORT_ALLOWLIST: COHORT }).syncCourse(
            'elp-course',
          )
        ).outcome,
      ).toBe('skipped');
      expect(records.upsertCustomObject).not.toHaveBeenCalled();
    });

    it('skips a course whose cohort is missing, without a FAILED row or a retry', async () => {
      loader.loadCourse.mockResolvedValue(
        courseSource('alp-course', { cohortId: COHORT }),
      );
      records.resolveCohort.mockRejectedValue(
        new ParentMissingError(DevRevLeafType.ASPIRE_COHORT, COHORT),
      );
      const result = await service().syncCourse('alp-course');
      expect(result.outcome).toBe('skipped');
      expect(result.reason).toContain('aspire_cohort c-1 is not in DevRev yet');
      expect(records.markWaiting).not.toHaveBeenCalled();
      expect(records.upsertCustomObject).not.toHaveBeenCalled();
    });
  });
});
