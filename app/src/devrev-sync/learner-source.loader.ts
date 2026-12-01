import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import {
  CohortSource,
  CourseProgressSource,
  PathwaySource,
  TestAttemptSource,
  TestLessonSource,
} from './lms-payloads';

/** Everything the LMS knows about one learner that goes to DevRev. */
export interface LearnerSnapshot {
  userId: string;
  /** One per course.params.cohortId among the learner's enrolled courses. */
  cohorts: CohortSource[];
  /** One per course.params.pathwayId among the learner's enrolled courses. */
  pathways: PathwaySource[];
}

interface CourseRow {
  courseId: string;
  tenantId: string | null;
  ordering: number | null;
  cohortId: string | null;
  pathwayId: string | null;
  noOfLessons: number | null;
  completedLessons: number | null;
  trackStatus: string | null;
  lastAccessedDate: Date | null;
  endDatetime: Date | null;
  lastLessonActivityAt: Date | null;
}

interface TestLessonRow extends TestLessonSource {
  courseId: string;
  subFormat: string;
  ordering: number | null;
}

/**
 * Column values from CourseStatus, EnrollmentStatus, LessonStatus and
 * LessonSubFormat. Plain strings: importing the entity files from here trips
 * their circular imports in unit tests.
 */
const PUBLISHED = 'published';
const SUB_FORMAT_QUIZ = 'quiz';
const SUB_FORMAT_ASSESSMENT = 'assessment';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Reads the LMS tables for the DevRev sync. Courses belong to an ALP cohort
 * through course.params.cohortId and to an ELP pathway through
 * course.params.pathwayId. Only published courses the learner has a
 * published enrollment in are counted.
 */
@Injectable()
export class LearnerSourceLoader {
  constructor(private readonly dataSource: DataSource) {}

  async load(userId: string): Promise<LearnerSnapshot> {
    const courses: CourseRow[] = await this.dataSource.query(
      `SELECT c."courseId", c."tenantId", c."ordering",
              c."params"->>'cohortId'  AS "cohortId",
              c."params"->>'pathwayId' AS "pathwayId",
              ct."noOfLessons", ct."completedLessons", ct."status" AS "trackStatus",
              ct."lastAccessedDate", ct."endDatetime",
              (SELECT MAX(lt."updatedAt") FROM lesson_track lt
                WHERE lt."userId" = ue."userId" AND lt."courseId" = c."courseId")
                AS "lastLessonActivityAt"
         FROM user_enrollments ue
         JOIN courses c ON c."courseId" = ue."courseId"
         LEFT JOIN course_track ct
                ON ct."courseId" = c."courseId" AND ct."userId" = ue."userId"
        WHERE ue."userId" = $1
          AND ue."status" = $2
          AND c."status" = $3
          AND (c."params"->>'cohortId' IS NOT NULL OR c."params"->>'pathwayId' IS NOT NULL)`,
      [userId, PUBLISHED, PUBLISHED],
    );

    const cohortCourses = groupBy(
      courses.filter((c) => isUuid(c.cohortId)),
      (c) => c.cohortId!,
    );
    const pathwayCourses = groupBy(
      courses.filter((c) => isUuid(c.pathwayId)),
      (c) => c.pathwayId!,
    );

    const cohortCourseIds = [...cohortCourses.values()]
      .flat()
      .map((c) => c.courseId);
    const { lessons, attempts } = await this.loadTests(userId, cohortCourseIds);

    const cohorts: CohortSource[] = [...cohortCourses].map(
      ([cohortId, rows]) => {
        const courseIds = new Set(rows.map((r) => r.courseId));
        const courseOrdering = new Map(
          rows.map((r) => [r.courseId, r.ordering ?? 0]),
        );
        const mine = lessons.filter((l) => courseIds.has(l.courseId));
        const quizLessons = mine.filter((l) => l.subFormat === SUB_FORMAT_QUIZ);
        const finalAssessment = pickFinalAssessment(
          mine.filter((l) => l.subFormat === SUB_FORMAT_ASSESSMENT),
          courseOrdering,
        );
        const quizIds = new Set(quizLessons.map((l) => l.lessonId));
        return {
          cohortId,
          courses: rows.map(toCourseProgress),
          quizLessons: quizLessons.map(toTestLesson),
          quizAttempts: attempts.filter((a) => quizIds.has(a.lessonId)),
          finalAssessment: finalAssessment
            ? toTestLesson(finalAssessment)
            : null,
          finalAttempts: finalAssessment
            ? attempts.filter((a) => a.lessonId === finalAssessment.lessonId)
            : [],
        };
      },
    );

    const pathways: PathwaySource[] = [...pathwayCourses].map(
      ([pathwayId, rows]) => ({
        pathwayId,
        tenantId: rows.find((r) => r.tenantId)?.tenantId ?? null,
        courses: rows.map(toCourseProgress),
      }),
    );

    return { userId, cohorts, pathways };
  }

  /** Learners with a published enrollment in any published course of a cohort. */
  userIdsInCohort(cohortId: string): Promise<string[]> {
    return this.userIdsWhere(`c."params"->>'cohortId' = $1`, [cohortId]);
  }

  /** Learners with a published enrollment in any published course of a pathway. */
  userIdsInPathway(pathwayId: string): Promise<string[]> {
    return this.userIdsWhere(`c."params"->>'pathwayId' = $1`, [pathwayId]);
  }

  /** Learners with a published enrollment in one course. */
  userIdsInCourse(courseId: string): Promise<string[]> {
    return this.userIdsWhere(`c."courseId" = $1`, [courseId]);
  }

  /** Published quiz and assessment lessons in these courses, and the learner's attempts. */
  private async loadTests(
    userId: string,
    courseIds: string[],
  ): Promise<{ lessons: TestLessonRow[]; attempts: TestAttemptSource[] }> {
    if (courseIds.length === 0) return { lessons: [], attempts: [] };
    const lessons: TestLessonRow[] = await this.dataSource.query(
      `SELECT l."lessonId", l."courseId", l."subFormat", l."ordering",
              l."totalMarks", l."passingMarks"
         FROM lessons l
        WHERE l."courseId" = ANY($1::uuid[])
          AND l."status" = $2
          AND l."parentId" IS NULL
          AND l."subFormat" = ANY($3::text[])`,
      [courseIds, PUBLISHED, [SUB_FORMAT_QUIZ, SUB_FORMAT_ASSESSMENT]],
    );
    if (lessons.length === 0) return { lessons, attempts: [] };
    const attempts: TestAttemptSource[] = await this.dataSource.query(
      `SELECT lt."lessonId", lt."attempt", lt."status", lt."score"
         FROM lesson_track lt
        WHERE lt."userId" = $1
          AND lt."lessonId" = ANY($2::uuid[])`,
      [userId, lessons.map((l) => l.lessonId)],
    );
    return { lessons, attempts };
  }

  private async userIdsWhere(
    condition: string,
    params: unknown[],
  ): Promise<string[]> {
    const rows: { userId: string }[] = await this.dataSource.query(
      `SELECT DISTINCT ue."userId"
         FROM user_enrollments ue
         JOIN courses c ON c."courseId" = ue."courseId"
        WHERE ${condition}
          AND ue."status" = $${params.length + 1}
          AND c."status" = $${params.length + 2}`,
      [...params, PUBLISHED, PUBLISHED],
    );
    return rows.map((r) => r.userId);
  }
}

/**
 * The cohort's final assessment: the published top-level lesson with
 * subFormat = assessment in the last course (highest course.ordering), and
 * the last such lesson in that course (highest lesson ordering). Same choice
 * as the user journey makes per course.
 */
export function pickFinalAssessment<
  T extends { courseId: string; ordering: number | null },
>(lessons: T[], courseOrdering: Map<string, number>): T | null {
  let best: T | null = null;
  for (const lesson of lessons) {
    if (!best) {
      best = lesson;
      continue;
    }
    const a = courseOrdering.get(lesson.courseId) ?? 0;
    const b = courseOrdering.get(best.courseId) ?? 0;
    if (a > b || (a === b && (lesson.ordering ?? 0) > (best.ordering ?? 0))) {
      best = lesson;
    }
  }
  return best;
}

function isUuid(value: string | null): boolean {
  return typeof value === 'string' && UUID.test(value);
}

function groupBy<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    map.set(k, [...(map.get(k) ?? []), row]);
  }
  return map;
}

function toCourseProgress(row: CourseRow): CourseProgressSource {
  return {
    courseId: row.courseId,
    noOfLessons: row.trackStatus === null ? null : Number(row.noOfLessons ?? 0),
    completedLessons:
      row.trackStatus === null ? null : Number(row.completedLessons ?? 0),
    trackStatus: row.trackStatus,
    lastAccessedDate: row.lastAccessedDate,
    endDatetime: row.endDatetime,
    lastLessonActivityAt: row.lastLessonActivityAt,
  };
}

function toTestLesson(row: TestLessonRow): TestLessonSource {
  return {
    lessonId: row.lessonId,
    totalMarks: row.totalMarks === null ? null : Number(row.totalMarks),
    passingMarks: row.passingMarks === null ? null : Number(row.passingMarks),
  };
}
