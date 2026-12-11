import { Injectable, Logger } from '@nestjs/common';
import { DevRevApiError } from './devrev.client';
import {
  courseKeys,
  courseTrackKeys,
  eventAttendanceKeys,
} from './devrev-keys';
import {
  DevRevRecordService,
  ParentMissingError,
} from './devrev-record.service';
import { DevRevSyncConfig } from './devrev-sync.config';
import { DevRevLeafType, NO_USER_ID } from './entities/devrev-sync.entity';
import { LearnerCourse, LearnerSourceLoader } from './learner-source.loader';
import {
  CourseSource,
  EventAttendanceSource,
  buildCourse,
  buildCourseTrack,
  buildEventAttendance,
  courseTitle,
  courseTrackTitle,
  eventAttendanceTitle,
} from './lms-payloads';

export interface LearnerSyncResult {
  userId: string;
  outcome: 'synced' | 'skipped';
  reason?: string;
  courses: number;
  courseTracks: number;
  events: number;
}

export interface CourseSyncResult {
  courseId: string;
  outcome: 'synced' | 'skipped';
  reason?: string;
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

/** Whether retrying can fix this failure (DevRev says for its own errors). */
const isRetryable = (error: unknown): boolean =>
  error instanceof DevRevApiError ? error.retryable : true;

/**
 * Writes the LMS's DevRev records:
 *
 * - syncLearner: for every course a learner is enrolled in, the
 *   aspire_course record (created if DevRev doesn't have it yet, updated if
 *   it changed), then their aspire_course_track, which references the course,
 *   the learner's Rev User and, for ALP, the aspire_cohort. Then an Attended
 *   event_attendance record for each event lesson they attended.
 * - syncCourse: one aspire_course on its own, when the course is created,
 *   changed, reordered, unpublished or deleted in the LMS.
 *
 * Rev Users and aspire_cohort records belong to the user service; a record
 * that needs one waits until it exists. Reads current state every time, so
 * repeated or late jobs converge on the same result.
 */
@Injectable()
export class LearnerSyncService {
  private readonly logger = new Logger('DevRevSync');

  constructor(
    private readonly config: DevRevSyncConfig,
    private readonly loader: LearnerSourceLoader,
    private readonly records: DevRevRecordService,
  ) {}

  async syncLearner(userId: string): Promise<LearnerSyncResult> {
    const skipped = (reason: string): LearnerSyncResult => ({
      userId,
      outcome: 'skipped',
      reason,
      courses: 0,
      courseTracks: 0,
      events: 0,
    });

    if (!this.config.canRun) return skipped('sync disabled');

    const snapshot = await this.loader.load(userId);
    const courses = snapshot.courses.filter((c) =>
      this.config.isCourseAllowed(c.course),
    );
    if (courses.length === 0) {
      return skipped('no cohort or pathway courses to sync');
    }

    const failures: unknown[] = [];
    const cohorts = new CohortCache(this.records);

    // Courses first: a course track needs its course's DevRev ID. They don't
    // depend on the learner, so they go even if the Rev User is missing.
    const written = new Map<string, { courseId: string; cohortId?: string }>();
    const waitingFor = new Set<string>();
    for (const { course } of courses) {
      try {
        const cohortId = await cohorts.get(course);
        const courseId = await this.upsertCourse(course, cohortId);
        written.set(course.courseId, { courseId, cohortId });
      } catch (error) {
        // A cohort the user service hasn't created yet: skip this course (and
        // its track) without a FAILED row or a retry. A backfill or the next
        // change for this learner picks it up once the cohort exists.
        if (error instanceof ParentMissingError) {
          waitingFor.add(error.message);
          continue;
        }
        failures.push(error);
        // Keep a FAILED row under the learner so retry-failed picks them up.
        if (isRetryable(error)) {
          await this.markTrackWaiting(userId, course, error);
        }
      }
    }

    let revUserId: string | null = null;
    try {
      revUserId = await this.records.resolveRevUser(userId);
    } catch (error) {
      // No Rev User yet: the user service creates it. Skip this learner's
      // tracks and events without a FAILED row or a retry.
      if (error instanceof ParentMissingError) waitingFor.add(error.message);
      else failures.push(error);
    }

    let tracks = 0;
    if (revUserId) {
      for (const item of courses) {
        const refs = written.get(item.course.courseId);
        if (!refs) continue; // its course failed; already counted
        try {
          await this.upsertCourseTrack(item, { revUserId, ...refs });
          tracks += 1;
        } catch (error) {
          failures.push(error);
        }
      }
    }

    let events = 0;
    if (revUserId) {
      const byId = new Map(courses.map((c) => [c.course.courseId, c.course]));
      const enrollments = new Map<string, Promise<string | undefined>>();
      for (const event of snapshot.events) {
        const course = byId.get(event.courseId);
        const refs = written.get(event.courseId);
        if (!course || !refs) continue; // not allowed, or its course failed
        try {
          let enrollmentId: Promise<string | undefined> | undefined;
          if (course.cohortId) {
            enrollmentId = enrollments.get(course.cohortId);
            if (!enrollmentId) {
              enrollmentId = this.records.findEnrollment(
                userId,
                course.cohortId,
              );
              enrollments.set(course.cohortId, enrollmentId);
            }
          }
          await this.upsertEventAttendance(course, event, {
            revUserId,
            cohortId: refs.cohortId,
            enrollmentId: await enrollmentId,
          });
          events += 1;
        } catch (error) {
          failures.push(error);
        }
      }
    }

    if (failures.length > 0) throw this.combine(`learner ${userId}`, failures);

    if (waitingFor.size > 0) {
      const reason = `waiting for ${[...waitingFor].join('; ')}`;
      this.logger.debug(`learner ${userId} partly skipped, ${reason}`);
      return {
        userId,
        outcome: 'skipped',
        reason,
        courses: written.size,
        courseTracks: tracks,
        events,
      };
    }

    this.logger.log(
      `learner ${userId} synced: courses=${written.size}, course_tracks=${tracks}, events=${events}`,
    );
    return {
      userId,
      outcome: 'synced',
      courses: written.size,
      courseTracks: tracks,
      events,
    };
  }

  /**
   * One course on its own. An unpublished or deleted course that was synced
   * before becomes status Unpublished; one that never was is left out.
   */
  async syncCourse(courseId: string): Promise<CourseSyncResult> {
    const skipped = (reason: string): CourseSyncResult => ({
      courseId,
      outcome: 'skipped',
      reason,
    });
    if (!this.config.canRun) return skipped('sync disabled');

    const course = await this.loader.loadCourse(courseId);
    if (!course) return skipped('not a cohort or pathway course');
    if (!this.config.isCourseAllowed(course)) {
      return skipped('cohort not in DEVREV_SYNC_COHORT_ALLOWLIST');
    }
    if (
      !course.active &&
      !(await this.records.wasSynced(
        DevRevLeafType.COURSE,
        courseKeys(courseId).externalId,
      ))
    ) {
      return skipped('unpublished and never synced');
    }

    try {
      const cohortId = await new CohortCache(this.records).get(course);
      await this.upsertCourse(course, cohortId);
    } catch (error) {
      // Its cohort isn't in DevRev yet: skip without a FAILED row or a retry.
      if (error instanceof ParentMissingError) {
        return skipped(`waiting for ${error.message}`);
      }
      throw this.combine(`course ${courseId}`, [error]);
    }
    this.logger.log(
      `course ${courseId} synced (${course.active ? 'Active' : 'Unpublished'})`,
    );
    return { courseId, outcome: 'synced' };
  }

  private async upsertCourse(
    course: CourseSource,
    cohortDevrevId: string | undefined,
  ): Promise<string> {
    const keys = courseKeys(course.courseId);
    const { devrevId } = await this.records.upsertCustomObject({
      leafType: DevRevLeafType.COURSE,
      uniqueKey: keys.uniqueKey,
      externalId: keys.externalId,
      title: courseTitle(course),
      fields: buildCourse(course, { cohortId: cohortDevrevId }),
      userId: NO_USER_ID,
      cohortId: course.cohortId,
      pathwayId: course.pathwayId,
      courseId: course.courseId,
    });
    return devrevId;
  }

  private async upsertCourseTrack(
    { course, track }: LearnerCourse,
    refs: { revUserId: string; courseId: string; cohortId?: string },
  ): Promise<void> {
    const keys = courseTrackKeys(track.userId, course.courseId);
    await this.records.upsertCustomObject({
      leafType: DevRevLeafType.COURSE_TRACK,
      uniqueKey: keys.uniqueKey,
      externalId: keys.externalId,
      title: courseTrackTitle(course, track),
      fields: buildCourseTrack(course, track, refs),
      userId: track.userId,
      cohortId: course.cohortId,
      pathwayId: course.pathwayId,
      courseId: course.courseId,
    });
  }

  private async upsertEventAttendance(
    course: CourseSource,
    event: EventAttendanceSource,
    refs: { revUserId: string; cohortId?: string; enrollmentId?: string },
  ): Promise<void> {
    const keys = eventAttendanceKeys(event.userId, event.eventId);
    await this.records.upsertCustomObject({
      leafType: DevRevLeafType.EVENT_ATTENDANCE,
      uniqueKey: keys.uniqueKey,
      externalId: keys.externalId,
      title: eventAttendanceTitle(event),
      fields: buildEventAttendance(course, event, refs),
      userId: event.userId,
      cohortId: course.cohortId,
      pathwayId: course.pathwayId,
      courseId: course.courseId,
    });
  }

  private markTrackWaiting(
    userId: string,
    course: CourseSource,
    error: unknown,
  ): Promise<void> {
    return this.records.markWaiting(
      DevRevLeafType.COURSE_TRACK,
      courseTrackKeys(userId, course.courseId).externalId,
      userId,
      course,
      `waiting for parent: ${(error as Error)?.message ?? String(error)}`,
    );
  }

  private combine(what: string, failures: unknown[]): LearnerSyncError {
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
      `${what}: ${failures.length} record(s) failed: ${messages.join('; ')}`,
      retryable,
      retryAfterMs,
      rateLimited ? retryAfterMs : null,
    );
  }
}

/** aspire_cohort DevRev IDs for one job; each cohort is looked up once. */
class CohortCache {
  private readonly ids = new Map<string, Promise<string>>();

  constructor(private readonly records: DevRevRecordService) {}

  /** The course's aspire_cohort DevRev ID; undefined for ELP courses. */
  get(course: CourseSource): Promise<string | undefined> {
    if (!course.cohortId) return Promise.resolve(undefined);
    let id = this.ids.get(course.cohortId);
    if (!id) {
      id = this.records.resolveCohort(course.cohortId);
      this.ids.set(course.cohortId, id);
    }
    return id;
  }
}
