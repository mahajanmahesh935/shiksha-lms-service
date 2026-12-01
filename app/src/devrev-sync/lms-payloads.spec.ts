import {
  CohortSource,
  CourseProgressSource,
  TestAttemptSource,
  buildAlpEnrollment,
  buildElpPathway,
  courseSetProgress,
  finalAssessmentResult,
  percentOf,
  quizStats,
  toCustomFields,
} from './lms-payloads';
import { pickFinalAssessment } from './learner-source.loader';

const USER = '11111111-1111-1111-1111-111111111111';
const COHORT = '22222222-2222-2222-2222-222222222222';

function course(
  over: Partial<CourseProgressSource> = {},
): CourseProgressSource {
  return {
    courseId: 'c1',
    noOfLessons: 10,
    completedLessons: 0,
    trackStatus: 'incomplete',
    lastAccessedDate: null,
    endDatetime: null,
    lastLessonActivityAt: null,
    ...over,
  };
}

const attempt = (over: Partial<TestAttemptSource>): TestAttemptSource => ({
  lessonId: 'L',
  attempt: 1,
  status: 'completed',
  score: 0,
  ...over,
});

describe('courseSetProgress', () => {
  it('is completed lessons over total lessons across courses', () => {
    const result = courseSetProgress([
      course({ courseId: 'a', noOfLessons: 10, completedLessons: 5 }),
      course({ courseId: 'b', noOfLessons: 30, completedLessons: 5 }),
    ]);
    expect(result.progress).toBe(25);
    expect(result.requiredComplete).toBe(false);
    expect(result.completionDate).toBeUndefined();
  });

  it('sends no progress when no course has lessons to count', () => {
    expect(courseSetProgress([]).progress).toBeUndefined();
    expect(
      courseSetProgress([
        course({
          noOfLessons: null,
          completedLessons: null,
          trackStatus: null,
        }),
      ]).progress,
    ).toBeUndefined();
  });

  it('caps completed lessons at the course total', () => {
    expect(
      courseSetProgress([course({ noOfLessons: 4, completedLessons: 9 })])
        .progress,
    ).toBe(100);
  });

  it('is complete when every course is completed or has no lessons, with the last completion date', () => {
    const result = courseSetProgress([
      course({
        courseId: 'a',
        trackStatus: 'completed',
        completedLessons: 10,
        endDatetime: '2026-10-01T10:00:00Z',
      }),
      course({
        courseId: 'b',
        trackStatus: 'completed',
        completedLessons: 10,
        endDatetime: '2026-11-15T23:30:00Z',
      }),
      course({ courseId: 'c', trackStatus: 'incomplete', noOfLessons: 0 }),
    ]);
    expect(result.requiredComplete).toBe(true);
    expect(result.completionDate).toBe('2026-11-15');
  });

  it('is not complete while a course has no track', () => {
    const result = courseSetProgress([
      course({ courseId: 'a', trackStatus: 'completed', completedLessons: 10 }),
      course({
        courseId: 'b',
        trackStatus: null,
        noOfLessons: null,
        completedLessons: null,
      }),
    ]);
    expect(result.requiredComplete).toBe(false);
  });

  it('takes the newest course or lesson activity', () => {
    const result = courseSetProgress([
      course({
        courseId: 'a',
        lastAccessedDate: new Date('2026-11-01T00:00:00Z'),
        lastLessonActivityAt: new Date('2026-11-20T08:00:00Z'),
      }),
      course({ courseId: 'b', lastAccessedDate: '2026-11-10T00:00:00Z' }),
    ]);
    expect(result.lastActivityAt).toBe('2026-11-20T08:00:00.000Z');
  });
});

describe('quizStats', () => {
  const quizzes = [
    { lessonId: 'q1', totalMarks: 10, passingMarks: null },
    { lessonId: 'q2', totalMarks: 4, passingMarks: null },
    { lessonId: 'q3', totalMarks: null, passingMarks: null },
  ];

  it('counts submitted and completed attempts, retakes included, and averages their percentages', () => {
    const stats = quizStats(quizzes, [
      attempt({ lessonId: 'q1', attempt: 1, status: 'submitted', score: 5 }),
      attempt({ lessonId: 'q1', attempt: 2, status: 'completed', score: 9 }),
      attempt({ lessonId: 'q2', status: 'completed', score: 1 }),
      attempt({ lessonId: 'q3', status: 'completed', score: 7 }),
      attempt({ lessonId: 'q2', attempt: 2, status: 'started', score: 0 }),
    ]);
    expect(stats.quizTotalAttempts).toBe(4);
    // (50 + 90 + 25) / 3; q3 has no totalMarks
    expect(stats.quizAvgScore).toBe(55);
  });

  it('sends 0 attempts and no average when quizzes exist but none was taken', () => {
    expect(quizStats(quizzes, [])).toEqual({
      quizTotalAttempts: 0,
      quizAvgScore: undefined,
    });
  });

  it('sends nothing for a cohort without quizzes', () => {
    expect(quizStats([], [attempt({})])).toEqual({});
  });
});

describe('finalAssessmentResult', () => {
  const lesson = { lessonId: 'F', totalMarks: 50, passingMarks: 30 };

  it('is passed with the best completed score once any attempt is completed', () => {
    expect(
      finalAssessmentResult(
        lesson,
        [
          attempt({
            lessonId: 'F',
            attempt: 1,
            status: 'submitted',
            score: 20,
          }),
          attempt({
            lessonId: 'F',
            attempt: 2,
            status: 'completed',
            score: 40,
          }),
        ],
        60,
      ),
    ).toEqual({ score: 80, passed: true });
  });

  it('is failed when only reviewed submitted attempts exist', () => {
    expect(
      finalAssessmentResult(
        lesson,
        [attempt({ lessonId: 'F', status: 'submitted', score: 20 })],
        60,
      ),
    ).toEqual({ score: 40, passed: false });
  });

  it('uses the default pass mark when the lesson has no passingMarks', () => {
    const noPass = { lessonId: 'F', totalMarks: 10, passingMarks: null };
    expect(
      finalAssessmentResult(
        noPass,
        [attempt({ lessonId: 'F', status: 'submitted', score: 7 })],
        60,
      ),
    ).toEqual({ score: 70, passed: true });
  });

  it('sends nothing when not taken or not reviewed yet', () => {
    expect(finalAssessmentResult(lesson, [], 60)).toEqual({});
    expect(
      finalAssessmentResult(
        lesson,
        [attempt({ lessonId: 'F', status: 'submitted', score: 0 })],
        60,
      ),
    ).toEqual({});
    expect(
      finalAssessmentResult(
        lesson,
        [attempt({ lessonId: 'F', status: 'incomplete', score: 30 })],
        60,
      ),
    ).toEqual({});
    expect(finalAssessmentResult(null, [attempt({})], 60)).toEqual({});
  });

  it('sends passed without a score when the lesson has no totalMarks', () => {
    expect(
      finalAssessmentResult(
        { lessonId: 'F', totalMarks: null, passingMarks: null },
        [attempt({ lessonId: 'F', score: 3 })],
        60,
      ),
    ).toEqual({ score: undefined, passed: true });
  });
});

describe('pickFinalAssessment', () => {
  it('takes the last assessment lesson of the last course', () => {
    const lessons = [
      { lessonId: 'a1', courseId: 'A', ordering: 9 },
      { lessonId: 'b1', courseId: 'B', ordering: 1 },
      { lessonId: 'b2', courseId: 'B', ordering: 2 },
    ];
    const ordering = new Map([
      ['A', 1],
      ['B', 2],
    ]);
    expect(pickFinalAssessment(lessons, ordering)?.lessonId).toBe('b2');
    expect(pickFinalAssessment([], ordering)).toBeNull();
  });
});

describe('builders', () => {
  const cohort: CohortSource = {
    cohortId: COHORT,
    courses: [course({ completedLessons: 5 })],
    quizLessons: [],
    quizAttempts: [],
    finalAssessment: null,
    finalAttempts: [],
  };

  it('alp_enrollment carries the shared key and the references', () => {
    const fields = buildAlpEnrollment(
      USER,
      cohort,
      { revUserId: 'don:revu', cohortId: 'don:coht' },
      60,
    );
    expect(fields).toMatchObject({
      rev_user: 'don:revu',
      aspire_cohort: 'don:coht',
      external_id: `${USER}:${COHORT}`,
      aspire_user_id: USER,
      alp_progress: 50,
      required_modules_complete: false,
    });
  });

  it('alp_enrollment never sends fields the user service owns', () => {
    const fields = toCustomFields(
      buildAlpEnrollment(USER, cohort, { revUserId: 'r', cohortId: 'c' }, 60),
    );
    for (const owned of [
      'application_status',
      'application_date',
      'lifecycle_stage',
      'is_latest_attempt',
    ]) {
      expect(fields).not.toHaveProperty(`tnt__${owned}`);
    }
  });

  it('elp_pathway is keyed by the pathway code', () => {
    const fields = buildElpPathway(
      USER,
      'ENTREPRENEURSHIP',
      {
        pathwayId: 'p',
        tenantId: null,
        courses: [course({ completedLessons: 10 })],
      },
      { revUserId: 'r' },
    );
    expect(fields).toEqual(
      expect.objectContaining({
        external_id: `${USER}:ENTREPRENEURSHIP`,
        pathway_code: 'ENTREPRENEURSHIP',
        progress: 100,
      }),
    );
    for (const owned of [
      'status',
      'is_current',
      'activated_at',
      'pathway_name',
    ]) {
      expect(fields).not.toHaveProperty(owned);
    }
  });

  it('toCustomFields prefixes names and drops empty values', () => {
    expect(
      toCustomFields({ a: 1, b: undefined, c: null, d: '', e: false }),
    ).toEqual({
      tnt__a: 1,
      tnt__e: false,
    });
  });

  it('percentOf rounds to 2 decimals and clamps', () => {
    expect(percentOf(1, 3)).toBe(33.33);
    expect(percentOf(12, 10)).toBe(100);
    expect(percentOf(5, 0)).toBeUndefined();
  });
});
