import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CourseSource, CourseTrackSource } from './lms-payloads';

/** One course the learner is enrolled in, and their progress in it. */
export interface LearnerCourse {
  course: CourseSource;
  track: CourseTrackSource;
}

/** Everything the LMS sends to DevRev for one learner. */
export interface LearnerSnapshot {
  userId: string;
  courses: LearnerCourse[];
}

interface Row {
  courseId: string;
  title: string;
  cohortId: string | null;
  pathwayId: string | null;
  ordering: number | null;
  courseStart: Date | null;
  courseEnd: Date | null;
  totalLessons: number | string | null;
  enrolledAt: Date | null;
  trackStatus: string | null;
  noOfLessons: number | null;
  completedLessons: number | null;
  trackStart: Date | null;
  trackEnd: Date | null;
  lastAccessedDate: Date | null;
  certificateIssued: boolean | null;
  lastLessonActivityAt: Date | null;
}

/**
 * Column value of CourseStatus, EnrollmentStatus and LessonStatus. A plain
 * string: importing the entity files from here trips their circular imports
 * in unit tests.
 */
const PUBLISHED = 'published';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Courses whose learners go to DevRev: published, and linked to a cohort or a pathway. */
const SYNCED_COURSE = `c."status" = '${PUBLISHED}'
  AND (c."params"->>'cohortId' IS NOT NULL OR c."params"->>'pathwayId' IS NOT NULL)`;

/**
 * Reads the LMS tables for the DevRev sync. A course is an ALP course when
 * course.params.cohortId is set and an ELP course when course.params.pathwayId
 * is. Only published courses the learner has a published enrollment in count.
 */
@Injectable()
export class LearnerSourceLoader {
  constructor(private readonly dataSource: DataSource) {}

  async load(userId: string): Promise<LearnerSnapshot> {
    const rows: Row[] = await this.dataSource.query(
      `SELECT c."courseId", c."title", c."ordering",
              c."params"->>'cohortId'  AS "cohortId",
              c."params"->>'pathwayId' AS "pathwayId",
              c."startDatetime" AS "courseStart", c."endDatetime" AS "courseEnd",
              (SELECT COUNT(*) FROM lessons l
                WHERE l."courseId" = c."courseId"
                  AND l."status" = $2
                  AND l."considerForPassing" = true
                  AND l."parentId" IS NULL) AS "totalLessons",
              ue."enrolledAt",
              ct."status" AS "trackStatus", ct."noOfLessons", ct."completedLessons",
              ct."startDatetime" AS "trackStart", ct."endDatetime" AS "trackEnd",
              ct."lastAccessedDate", ct."certificateIssued",
              (SELECT MAX(lt."updatedAt") FROM lesson_track lt
                WHERE lt."userId" = ue."userId" AND lt."courseId" = c."courseId")
                AS "lastLessonActivityAt"
         FROM user_enrollments ue
         JOIN courses c ON c."courseId" = ue."courseId"
         LEFT JOIN course_track ct
                ON ct."courseId" = c."courseId" AND ct."userId" = ue."userId"
        WHERE ue."userId" = $1
          AND ue."status" = $2
          AND ${SYNCED_COURSE}`,
      [userId, PUBLISHED],
    );

    const courses: LearnerCourse[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      // One course_track per learner and course; guard against duplicate rows.
      if (seen.has(row.courseId)) continue;
      const cohortId = isUuid(row.cohortId) ? row.cohortId : null;
      const pathwayId = isUuid(row.pathwayId) ? row.pathwayId : null;
      if (!cohortId && !pathwayId) continue;
      seen.add(row.courseId);
      courses.push({
        course: {
          courseId: row.courseId,
          title: row.title,
          active: true, // only published courses are loaded here
          cohortId,
          pathwayId,
          totalLessons: Number(row.totalLessons ?? 0),
          ordering: row.ordering === null ? null : Number(row.ordering),
          startDatetime: row.courseStart,
          endDatetime: row.courseEnd,
        },
        track: {
          userId,
          courseId: row.courseId,
          enrolledAt: row.enrolledAt,
          status: row.trackStatus,
          noOfLessons:
            row.noOfLessons === null ? null : Number(row.noOfLessons),
          completedLessons:
            row.completedLessons === null ? null : Number(row.completedLessons),
          startDatetime: row.trackStart,
          endDatetime: row.trackEnd,
          lastAccessedDate: row.lastAccessedDate,
          lastLessonActivityAt: row.lastLessonActivityAt,
          certificateIssued: row.certificateIssued,
        },
      });
    }
    return { userId, courses };
  }

  /**
   * One course in any status, for a course job: null when it doesn't exist
   * or belongs to no cohort or pathway. Unpublished and archived (deleted)
   * courses come back with active = false.
   */
  async loadCourse(courseId: string): Promise<CourseSource | null> {
    const rows: Array<{
      courseId: string;
      title: string;
      status: string;
      cohortId: string | null;
      pathwayId: string | null;
      ordering: number | null;
      startDatetime: Date | null;
      endDatetime: Date | null;
      totalLessons: number | string | null;
    }> = await this.dataSource.query(
      `SELECT c."courseId", c."title", c."status", c."ordering",
              c."params"->>'cohortId'  AS "cohortId",
              c."params"->>'pathwayId' AS "pathwayId",
              c."startDatetime", c."endDatetime",
              (SELECT COUNT(*) FROM lessons l
                WHERE l."courseId" = c."courseId"
                  AND l."status" = $2
                  AND l."considerForPassing" = true
                  AND l."parentId" IS NULL) AS "totalLessons"
         FROM courses c
        WHERE c."courseId" = $1`,
      [courseId, PUBLISHED],
    );
    const row = rows[0];
    if (!row) return null;
    const cohortId = isUuid(row.cohortId) ? row.cohortId : null;
    const pathwayId = isUuid(row.pathwayId) ? row.pathwayId : null;
    if (!cohortId && !pathwayId) return null;
    return {
      courseId: row.courseId,
      title: row.title,
      active: row.status === PUBLISHED,
      cohortId,
      pathwayId,
      totalLessons: Number(row.totalLessons ?? 0),
      ordering: row.ordering === null ? null : Number(row.ordering),
      startDatetime: row.startDatetime,
      endDatetime: row.endDatetime,
    };
  }

  /** Learners with a published enrollment in any synced course of a cohort. */
  userIdsInCohort(cohortId: string): Promise<string[]> {
    return this.userIdsWhere(`c."params"->>'cohortId' = $1`, [cohortId]);
  }

  /** Learners with a published enrollment in any synced course of a pathway. */
  userIdsInPathway(pathwayId: string): Promise<string[]> {
    return this.userIdsWhere(`c."params"->>'pathwayId' = $1`, [pathwayId]);
  }

  /** Learners with a published enrollment in one synced course. */
  userIdsInCourse(courseId: string): Promise<string[]> {
    return this.userIdsWhere(`c."courseId" = $1`, [courseId]);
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
          AND ${SYNCED_COURSE}`,
      [...params, PUBLISHED],
    );
    return rows.map((r) => r.userId);
  }
}

function isUuid(value: string | null): value is string {
  return typeof value === 'string' && UUID.test(value);
}
