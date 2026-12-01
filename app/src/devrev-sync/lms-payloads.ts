import { createHash } from 'crypto';
import { requiredCoursesCompletionSummary } from '../tracking/required-courses.util';
import { cohortKeys, enrollmentKeys, pathwayKeys } from './devrev-keys';

/**
 * Pure builders from LMS rows to DevRev field maps. No I/O here, so every
 * mapping rule is unit-tested in lms-payloads.spec.ts, and
 * schema-conformance.spec.ts checks every field against
 * docs/devrev/schemas/*.schema.json.
 *
 * Builders return names without the tnt__ prefix; toCustomFields() adds it.
 * They return only fields the LMS owns, plus the key and reference fields
 * every write needs. Fields owned by the user service (application_status,
 * lifecycle_stage, pathway status, ...) are never sent, not even empty.
 */

export type FieldMap = Record<
  string,
  string | number | boolean | string[] | null | undefined
>;

/** One course the learner is enrolled in, with their course_track row if any. */
export interface CourseProgressSource {
  courseId: string;
  /** course_track.noOfLessons; null when the learner has no course_track row. */
  noOfLessons: number | null;
  completedLessons: number | null;
  /** course_track.status; null when there is no row. */
  trackStatus: string | null;
  lastAccessedDate: Date | string | null;
  /** course_track.endDatetime: set when the course was completed. */
  endDatetime: Date | string | null;
  /** Newest lesson_track.updatedAt in this course. */
  lastLessonActivityAt: Date | string | null;
}

/** A published test lesson (quiz or final assessment). */
export interface TestLessonSource {
  lessonId: string;
  totalMarks: number | null;
  passingMarks: number | null;
}

/** One lesson_track row of a test lesson. */
export interface TestAttemptSource {
  lessonId: string;
  attempt: number;
  status: string;
  /** Raw marks, out of the lesson's totalMarks. */
  score: number | null;
}

export interface CohortSource {
  /** course.params.cohortId: part of the DevRev key. */
  cohortId: string;
  courses: CourseProgressSource[];
  /** Published lessons with subFormat = quiz in this cohort's courses. */
  quizLessons: TestLessonSource[];
  quizAttempts: TestAttemptSource[];
  /** The cohort's final assessment lesson (see LearnerSourceLoader), if any. */
  finalAssessment: TestLessonSource | null;
  finalAttempts: TestAttemptSource[];
}

export interface PathwaySource {
  /** course.params.pathwayId (user-service pathways.id). */
  pathwayId: string;
  /** Tenant of the pathway's courses, sent to the user service as tenantid. */
  tenantId: string | null;
  courses: CourseProgressSource[];
}

export interface ParentRefs {
  /** DevRev ID of the learner's Rev User. */
  revUserId: string;
  /** DevRev ID of the cohort's aspire_cohort record. */
  cohortId?: string;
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

/** Percentage of marks, rounded to 2 decimals; undefined without totalMarks. */
export function percentOf(
  score: number | null | undefined,
  totalMarks: number | null | undefined,
): number | undefined {
  if (!totalMarks || totalMarks <= 0) return undefined;
  const pct = ((Number(score) || 0) / totalMarks) * 100;
  return Math.round(Math.min(100, Math.max(0, pct)) * 100) / 100;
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

// ---------- metrics ----------

/**
 * TrackingStatus values (course-track.entity.ts). Plain strings: importing
 * the entity files from pure code trips their circular imports.
 */
export const TRACK_COMPLETED = 'completed';
export const TRACK_SUBMITTED = 'submitted';

/** Attempts that count as taken: the learner submitted, or it was graded. */
const TAKEN: ReadonlySet<string> = new Set([TRACK_COMPLETED, TRACK_SUBMITTED]);

export interface CourseSetProgress {
  /** completed lessons ÷ total lessons across the courses, 0 to 100. */
  progress?: number;
  lastActivityAt?: string;
  requiredComplete: boolean;
  /** Date the last required course was completed; only when requiredComplete. */
  completionDate?: string;
}

/**
 * Progress over a set of courses (one cohort's or one pathway's). Lessons are
 * counted from course_track, which counts published lessons with
 * considerForPassing = true. A course without a track adds nothing to the
 * lesson counts but still blocks requiredComplete.
 */
export function courseSetProgress(
  courses: CourseProgressSource[],
): CourseSetProgress {
  let total = 0;
  let completed = 0;
  const tracks: Array<{ status: string; noOfLessons: number }> = [];
  for (const course of courses) {
    if (course.trackStatus === null || course.noOfLessons === null) continue;
    const lessons = Math.max(0, Number(course.noOfLessons) || 0);
    total += lessons;
    completed += Math.min(
      lessons,
      Math.max(0, Number(course.completedLessons) || 0),
    );
    tracks.push({ status: course.trackStatus, noOfLessons: lessons });
  }

  const { allRequiredCoursesCompleted } = requiredCoursesCompletionSummary(
    tracks,
    courses.length,
  );

  const lastActivity = latest(
    courses.flatMap((c) => [c.lastAccessedDate, c.lastLessonActivityAt]),
  );
  const completedAt = allRequiredCoursesCompleted
    ? latest(
        courses
          .filter((c) => c.trackStatus === TRACK_COMPLETED)
          .map((c) => c.endDatetime),
      )
    : undefined;

  return {
    progress: total > 0 ? Math.round((completed / total) * 100) : undefined,
    lastActivityAt: toTimestamp(lastActivity),
    requiredComplete: allRequiredCoursesCompleted,
    completionDate: toDate(completedAt),
  };
}

export interface QuizStats {
  quizTotalAttempts?: number;
  quizAvgScore?: number;
}

/**
 * Check-your-knowledge quizzes in one cohort. Attempts count once submitted
 * or completed (retakes included). The average is over those attempts, as a
 * percentage of each quiz's totalMarks; quizzes without totalMarks don't
 * count towards it. Nothing is sent for a cohort with no quizzes.
 */
export function quizStats(
  lessons: TestLessonSource[],
  attempts: TestAttemptSource[],
): QuizStats {
  if (lessons.length === 0) return {};
  const byId = new Map(lessons.map((l) => [l.lessonId, l]));
  const taken = attempts.filter(
    (a) => byId.has(a.lessonId) && TAKEN.has(a.status),
  );
  const percents = taken
    .map((a) => percentOf(a.score, byId.get(a.lessonId)!.totalMarks))
    .filter((p): p is number => p !== undefined);
  return {
    quizTotalAttempts: taken.length,
    quizAvgScore:
      percents.length > 0
        ? Math.round(
            (percents.reduce((sum, p) => sum + p, 0) / percents.length) * 100,
          ) / 100
        : undefined,
  };
}

export interface FinalAssessmentResult {
  score?: number;
  passed?: boolean;
}

/**
 * The final assessment result. The assessment service writes the outcome to
 * lesson_track (update-test-progress): COMPLETED = pass, SUBMITTED = fail or
 * not reviewed yet. So:
 *
 * - any COMPLETED attempt: passed, with the best completed score;
 * - else a SUBMITTED attempt with a score above 0: reviewed and failed, with
 *   the best score; passed is false unless the score reaches the pass mark
 *   (the lesson's passingMarks, or passPercent when it has none);
 * - else (no attempt, or submitted with score 0): not taken or not reviewed
 *   yet, so nothing is sent.
 *
 * The score is sent only when the lesson has totalMarks.
 */
export function finalAssessmentResult(
  lesson: TestLessonSource | null,
  attempts: TestAttemptSource[],
  passPercent: number,
): FinalAssessmentResult {
  if (!lesson) return {};
  const mine = attempts.filter((a) => a.lessonId === lesson.lessonId);
  const best = (rows: TestAttemptSource[]) =>
    rows.reduce<TestAttemptSource | undefined>(
      (top, a) => (!top || (a.score ?? 0) >= (top.score ?? 0) ? a : top),
      undefined,
    );

  const completed = best(mine.filter((a) => a.status === TRACK_COMPLETED));
  if (completed) {
    return {
      score: percentOf(completed.score, lesson.totalMarks),
      passed: true,
    };
  }

  const reviewed = best(
    mine.filter((a) => a.status === TRACK_SUBMITTED && (a.score ?? 0) > 0),
  );
  if (!reviewed) return {};
  const score = percentOf(reviewed.score, lesson.totalMarks);
  const passMark =
    lesson.passingMarks && lesson.totalMarks
      ? percentOf(lesson.passingMarks, lesson.totalMarks)!
      : passPercent;
  return { score, passed: score !== undefined && score >= passMark };
}

// ---------- builders ----------

/** Key fields of an aspire_cohort record, for a stub created as a parent. */
export function cohortKeyFields(cohortId: string): FieldMap {
  return { external_id: cohortKeys(cohortId).externalId, cohort_id: cohortId };
}

/**
 * The alp_enrollment fields the LMS owns: course progress, completion, quiz
 * and final-assessment results. Not sent (see README "Not covered yet"):
 * orientation_progress, orientation_completed_date, is_enrolled,
 * engagement_level and lifecycle_stage.
 */
export function buildAlpEnrollment(
  userId: string,
  cohort: CohortSource,
  refs: ParentRefs,
  passPercent: number,
): FieldMap {
  const progress = courseSetProgress(cohort.courses);
  const quiz = quizStats(cohort.quizLessons, cohort.quizAttempts);
  const final = finalAssessmentResult(
    cohort.finalAssessment,
    cohort.finalAttempts,
    passPercent,
  );
  return {
    rev_user: refs.revUserId,
    aspire_cohort: refs.cohortId,
    external_id: enrollmentKeys(userId, cohort.cohortId).externalId,
    aspire_user_id: userId,
    alp_progress: progress.progress,
    last_activity_at: progress.lastActivityAt,
    required_modules_complete: progress.requiredComplete,
    completion_date: progress.completionDate,
    final_assessment_score: final.score,
    final_assessment_passed: final.passed,
    quiz_avg_score: quiz.quizAvgScore,
    quiz_total_attempts: quiz.quizTotalAttempts,
  };
}

/**
 * The elp_pathway fields the LMS owns: progress and last_activity_at. The
 * user service sends pathway_name, activated_at, status and is_current.
 */
export function buildElpPathway(
  userId: string,
  pathwayKey: string,
  pathway: PathwaySource,
  refs: Pick<ParentRefs, 'revUserId'>,
): FieldMap {
  const progress = courseSetProgress(pathway.courses);
  return {
    rev_user: refs.revUserId,
    external_id: pathwayKeys(userId, pathwayKey).externalId,
    aspire_user_id: userId,
    pathway_code: pathwayKey,
    progress: progress.progress,
    last_activity_at: progress.lastActivityAt,
  };
}

/**
 * Titles are sent only when the LMS creates a record. The user service owns
 * the title ("{userId} · {cohort name}") and replaces this one on its next
 * sync; the LMS doesn't know cohort names.
 */
export function enrollmentTitle(userId: string, cohortId: string): string {
  return `${userId} · ${cohortId}`;
}

export function pathwayTitle(userId: string, pathwayName: string): string {
  return `${userId} · ${pathwayName}`;
}
