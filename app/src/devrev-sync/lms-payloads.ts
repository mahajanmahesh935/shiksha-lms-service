import { createHash } from 'crypto';
import {
  cohortKeys,
  courseKeys,
  courseTrackKeys,
  eventAttendanceKeys,
} from './devrev-keys';

/**
 * Pure builders from LMS rows to DevRev field maps. No I/O here, so every
 * mapping rule is unit-tested in lms-payloads.spec.ts, and
 * schema-conformance.spec.ts checks every field against
 * docs/devrev/schemas/{aspire_course,aspire_course_track,event_attendance}.schema.json.
 *
 * Builders return names without the tnt__ prefix; toCustomFields() adds it.
 */

export type FieldMap = Record<
  string,
  string | number | boolean | string[] | null | undefined
>;

export type Program = 'ALP' | 'ELP';

/** A course that belongs to an ALP cohort or an ELP pathway. */
export interface CourseSource {
  courseId: string;
  title: string;
  /** Published in the LMS. False once it is unpublished or deleted (archived). */
  active: boolean;
  /** course.params.cohortId (ALP). */
  cohortId: string | null;
  /** course.params.pathwayId (ELP). */
  pathwayId: string | null;
  /** Published top-level lessons with considerForPassing = true. */
  totalLessons: number;
  ordering: number | null;
  startDatetime: Date | string | null;
  endDatetime: Date | string | null;
}

/** A learner's published enrollment in a course, with their course_track row if any. */
export interface CourseTrackSource {
  userId: string;
  courseId: string;
  enrolledAt: Date | string | null;
  /** course_track.status; null when the learner has no course_track row yet. */
  status: string | null;
  noOfLessons: number | null;
  completedLessons: number | null;
  startDatetime: Date | string | null;
  /** course_track.endDatetime: set when the course was completed. */
  endDatetime: Date | string | null;
  lastAccessedDate: Date | string | null;
  /** Newest lesson_track.updatedAt in this course. */
  lastLessonActivityAt: Date | string | null;
  certificateIssued: boolean | null;
}

/**
 * A learner's attendance at an event lesson (format = event): a completed
 * lesson_track, which the event service sets through
 * PATCH /tracking/event/:eventId when the learner attended.
 */
export interface EventAttendanceSource {
  userId: string;
  /** The event lesson's media.source: the event service's eventId. */
  eventId: string;
  /** Lesson title; the event's own title lives in the event service. */
  lessonTitle: string;
  courseId: string;
  /** lesson_track.timeSpent in seconds (the most among completed attempts). */
  timeSpentSeconds: number | null;
}

// ---------- value helpers ----------

/** YYYY-MM-DD for DevRev date fields; undefined for empty or invalid input. */
export function toDate(
  value: Date | string | null | undefined,
): string | undefined {
  if (!value) return undefined;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value))
    return value;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime())
    ? undefined
    : date.toISOString().slice(0, 10);
}

/** ISO 8601 for DevRev timestamp fields; undefined for empty or invalid input. */
export function toTimestamp(
  value: Date | string | null | undefined,
): string | undefined {
  if (!value) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** The newest of several dates, or undefined when none is valid. */
export function latest(
  values: Array<Date | string | null | undefined>,
): Date | undefined {
  let best: Date | undefined;
  for (const value of values) {
    if (!value) continue;
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) continue;
    if (!best || date > best) best = date;
  }
  return best;
}

/** Adds the tnt__ prefix and drops empty values so DevRev only gets what we have. */
export function toCustomFields(fields: FieldMap): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === '') continue;
    out[`tnt__${key}`] = value;
  }
  return out;
}

/** Stable sha256 of a payload, to skip API calls when nothing changed. */
export function payloadHash(payload: unknown): string {
  return createHash('sha256').update(stableStringify(payload)).digest('hex');
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify((value as any)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

// ---------- rules ----------

/** ALP when the course has a cohort, ELP when it has only a pathway. */
export function programOf(course: {
  cohortId: string | null;
  pathwayId: string | null;
}): Program | undefined {
  if (course.cohortId) return 'ALP';
  if (course.pathwayId) return 'ELP';
  return undefined;
}

/**
 * course_track.status (TrackingStatus values) to the course_track status
 * enum. A learner who is enrolled but has no course_track row is Not Started.
 */
const TRACK_STATUS: Record<string, string> = {
  not_started: 'Not Started',
  started: 'Started',
  incomplete: 'Incomplete',
  submitted: 'Submitted',
  completed: 'Completed',
  not_eligible: 'Not Eligible',
};
export const TRACK_COMPLETED = 'completed';

export function trackStatus(status: string | null): string | undefined {
  if (status === null) return TRACK_STATUS.not_started;
  return TRACK_STATUS[status];
}

/** completed ÷ total × 100, rounded, 0 to 100; undefined when there is nothing to count. */
export function progressPercent(
  completed: number | null | undefined,
  total: number | null | undefined,
): number | undefined {
  const t = Math.max(0, Number(total) || 0);
  if (t === 0) return undefined;
  const c = Math.min(t, Math.max(0, Number(completed) || 0));
  return Math.round((c / t) * 100);
}

// ---------- builders ----------

/** Key fields of an aspire_cohort stub (only with DEVREV_SYNC_CREATE_PARENTS). */
export function cohortKeyFields(cohortId: string): FieldMap {
  const keys = cohortKeys(cohortId);
  return { external_id: keys.externalId, cohort_id: cohortId };
}

/** DevRev IDs of the records an aspire_course points at. */
export interface CourseRefs {
  /** DevRev ID of the course's aspire_cohort record (ALP courses). */
  cohortId?: string;
}

/** Fields of an aspire_course record. */
export function buildCourse(course: CourseSource, refs: CourseRefs): FieldMap {
  const keys = courseKeys(course.courseId);
  return {
    external_id: keys.externalId,
    course_id: course.courseId,
    aspire_cohort: refs.cohortId,
    course_name: course.title,
    program: programOf(course),
    status: course.active ? 'Active' : 'Unpublished',
    cohort_id: course.cohortId ?? undefined,
    pathway_id: course.pathwayId ?? undefined,
    total_lessons: Math.max(0, Number(course.totalLessons) || 0),
    ordering:
      course.ordering === null || course.ordering === undefined
        ? undefined
        : Number(course.ordering),
    start_date: toDate(course.startDatetime),
    end_date: toDate(course.endDatetime),
  };
}

export interface CourseTrackRefs extends CourseRefs {
  /** DevRev ID of the learner's Rev User. */
  revUserId: string;
  /** DevRev ID of the aspire_course record. */
  courseId: string;
}

/**
 * Fields of an aspire_course_track record. Lesson counts come from the learner's
 * course_track row (what the learner sees); without a row, completed is 0
 * and the total is the course's.
 */
export function buildCourseTrack(
  course: CourseSource,
  track: CourseTrackSource,
  refs: CourseTrackRefs,
): FieldMap {
  const keys = courseTrackKeys(track.userId, course.courseId);
  const hasTrack = track.status !== null;
  const total = hasTrack
    ? Math.max(0, Number(track.noOfLessons) || 0)
    : Math.max(0, Number(course.totalLessons) || 0);
  const completed = hasTrack
    ? Math.min(total, Math.max(0, Number(track.completedLessons) || 0))
    : 0;
  return {
    rev_user: refs.revUserId,
    course: refs.courseId,
    aspire_cohort: refs.cohortId,
    external_id: keys.externalId,
    aspire_user_id: track.userId,
    course_id: course.courseId,
    program: programOf(course),
    cohort_id: course.cohortId ?? undefined,
    pathway_id: course.pathwayId ?? undefined,
    status: trackStatus(track.status),
    completed_lessons: completed,
    total_lessons: total,
    progress: progressPercent(completed, total),
    enrolled_at: toTimestamp(track.enrolledAt),
    started_at: toTimestamp(track.startDatetime),
    completed_at:
      track.status === TRACK_COMPLETED
        ? toTimestamp(track.endDatetime)
        : undefined,
    last_activity_at: toTimestamp(
      latest([track.lastAccessedDate, track.lastLessonActivityAt]),
    ),
    certificate_issued: hasTrack ? !!track.certificateIssued : undefined,
  };
}

export interface EventAttendanceRefs extends CourseRefs {
  /** DevRev ID of the learner's Rev User. */
  revUserId: string;
  /** DevRev ID of the learner's alp_enrollment for the cohort (ALP), if found. */
  enrollmentId?: string;
}

/**
 * Fields of an event_attendance record. The LMS only hears about attendance,
 * so it only ever sends Attended. event_date, event_type and the other
 * statuses (Enrolled, No-show, Cancelled) live in the event service and are
 * not sent.
 */
export function buildEventAttendance(
  course: CourseSource,
  event: EventAttendanceSource,
  refs: EventAttendanceRefs,
): FieldMap {
  const keys = eventAttendanceKeys(event.userId, event.eventId);
  const seconds = Math.max(0, Number(event.timeSpentSeconds) || 0);
  return {
    rev_user: refs.revUserId,
    external_id: keys.externalId,
    aspire_user_id: event.userId,
    program: programOf(course),
    aspire_cohort: refs.cohortId,
    alp_enrollment: refs.enrollmentId,
    event_id: event.eventId,
    event_name: event.lessonTitle || undefined,
    attendance_status: 'Attended',
    attended_minutes: seconds > 0 ? Math.round(seconds / 60) : undefined,
  };
}

/** Record titles. The LMS owns these records, so titles are kept up to date. */
export function courseTitle(course: CourseSource): string {
  return course.title || course.courseId;
}

export function eventAttendanceTitle(event: EventAttendanceSource): string {
  return `${event.lessonTitle || event.eventId} · ${event.userId}`;
}

export function courseTrackTitle(
  course: CourseSource,
  track: CourseTrackSource,
): string {
  return `${courseTitle(course)} · ${track.userId}`;
}
