import {
  CourseSource,
  CourseTrackSource,
  buildCourse,
  buildCourseTrack,
  buildEventAttendance,
  courseTrackTitle,
  payloadHash,
  programOf,
  progressPercent,
  toCustomFields,
  toDate,
  toTimestamp,
  trackStatus,
} from './lms-payloads';

const course: CourseSource = {
  courseId: 'course-1',
  title: 'Leadership Foundations',
  active: true,
  cohortId: 'cohort-1',
  pathwayId: null,
  totalLessons: 8,
  ordering: 0,
  startDatetime: null,
  endDatetime: null,
};

const track: CourseTrackSource = {
  userId: 'user-1',
  courseId: 'course-1',
  enrolledAt: '2026-10-01T09:00:00.000Z',
  status: 'incomplete',
  noOfLessons: 8,
  completedLessons: 3,
  startDatetime: '2026-10-02T09:00:00.000Z',
  endDatetime: null,
  lastAccessedDate: '2026-10-05T09:00:00.000Z',
  lastLessonActivityAt: '2026-10-06T09:00:00.000Z',
  certificateIssued: false,
};

const refs = {
  revUserId: 'don:revu',
  courseId: 'don:course',
  cohortId: 'don:cohort',
};

describe('value helpers', () => {
  it('formats dates and timestamps, and drops invalid ones', () => {
    expect(toDate(new Date('2026-11-05T23:00:00Z'))).toBe('2026-11-05');
    expect(toDate('2026-11-05')).toBe('2026-11-05');
    expect(toDate('nonsense')).toBeUndefined();
    expect(toTimestamp('2026-11-05T10:00:00Z')).toBe(
      '2026-11-05T10:00:00.000Z',
    );
    expect(toTimestamp(null)).toBeUndefined();
  });

  it('prefixes fields with tnt__ and drops empty values, keeping 0 and false', () => {
    expect(
      toCustomFields({ a: 0, b: false, c: '', d: null, e: undefined, f: 'x' }),
    ).toEqual({ tnt__a: 0, tnt__b: false, tnt__f: 'x' });
  });

  it('hashes independent of key order', () => {
    expect(payloadHash({ a: 1, b: 2 })).toBe(payloadHash({ b: 2, a: 1 }));
    expect(payloadHash({ a: 1 })).not.toBe(payloadHash({ a: 2 }));
  });
});

describe('rules', () => {
  it('program: ALP for a cohort course, ELP for a pathway course', () => {
    expect(programOf({ cohortId: 'c', pathwayId: null })).toBe('ALP');
    expect(programOf({ cohortId: null, pathwayId: 'p' })).toBe('ELP');
    expect(programOf({ cohortId: 'c', pathwayId: 'p' })).toBe('ALP');
    expect(programOf({ cohortId: null, pathwayId: null })).toBeUndefined();
  });

  it('status: every course_track status, and Not Started without a track', () => {
    expect(trackStatus(null)).toBe('Not Started');
    expect(trackStatus('not_started')).toBe('Not Started');
    expect(trackStatus('incomplete')).toBe('Incomplete');
    expect(trackStatus('completed')).toBe('Completed');
    expect(trackStatus('not_eligible')).toBe('Not Eligible');
    expect(trackStatus('something_new')).toBeUndefined();
  });

  it('progress: rounded percent, clamped, nothing when there are no lessons', () => {
    expect(progressPercent(3, 8)).toBe(38);
    expect(progressPercent(9, 8)).toBe(100);
    expect(progressPercent(-1, 8)).toBe(0);
    expect(progressPercent(0, 0)).toBeUndefined();
    expect(progressPercent(null, null)).toBeUndefined();
  });
});

describe('buildCourse', () => {
  it('sends the course with its cohort and countable lessons', () => {
    expect(buildCourse(course, { cohortId: 'don:cohort' })).toEqual({
      external_id: 'course-1',
      course_id: 'course-1',
      aspire_cohort: 'don:cohort',
      course_name: 'Leadership Foundations',
      program: 'ALP',
      status: 'Active',
      cohort_id: 'cohort-1',
      pathway_id: undefined,
      total_lessons: 8,
      ordering: 0,
      start_date: undefined,
      end_date: undefined,
    });
  });

  it('an ELP course carries its pathway', () => {
    expect(
      buildCourse({ ...course, cohortId: null, pathwayId: 'path-1' }, {}),
    ).toMatchObject({
      program: 'ELP',
      aspire_cohort: undefined,
      cohort_id: undefined,
      pathway_id: 'path-1',
    });
  });

  it('an unpublished or deleted course is Unpublished', () => {
    expect(buildCourse({ ...course, active: false }, {}).status).toBe(
      'Unpublished',
    );
  });
});

describe('buildCourseTrack', () => {
  it('sends progress from the learner course_track', () => {
    expect(buildCourseTrack(course, track, refs)).toEqual({
      rev_user: 'don:revu',
      course: 'don:course',
      aspire_cohort: 'don:cohort',
      external_id: 'user-1:course-1',
      aspire_user_id: 'user-1',
      course_id: 'course-1',
      program: 'ALP',
      cohort_id: 'cohort-1',
      pathway_id: undefined,
      status: 'Incomplete',
      completed_lessons: 3,
      total_lessons: 8,
      progress: 38,
      enrolled_at: '2026-10-01T09:00:00.000Z',
      started_at: '2026-10-02T09:00:00.000Z',
      completed_at: undefined,
      last_activity_at: '2026-10-06T09:00:00.000Z',
      certificate_issued: false,
    });
  });

  it('sets completed_at only once completed', () => {
    const done = buildCourseTrack(
      course,
      {
        ...track,
        status: 'completed',
        completedLessons: 8,
        endDatetime: '2026-11-01T10:00:00Z',
      },
      refs,
    );
    expect(done).toMatchObject({
      status: 'Completed',
      progress: 100,
      completed_at: '2026-11-01T10:00:00.000Z',
    });
    // endDatetime left over from an earlier completion doesn't count.
    expect(
      buildCourseTrack(
        course,
        { ...track, endDatetime: '2026-11-01T10:00:00Z' },
        refs,
      ).completed_at,
    ).toBeUndefined();
  });

  it('an enrolled learner with no track yet is Not Started at 0 of the course total', () => {
    const payload = buildCourseTrack(
      course,
      {
        ...track,
        status: null,
        noOfLessons: null,
        completedLessons: null,
        startDatetime: null,
        lastAccessedDate: null,
        lastLessonActivityAt: null,
        certificateIssued: null,
      },
      refs,
    );
    expect(payload).toMatchObject({
      status: 'Not Started',
      completed_lessons: 0,
      total_lessons: 8,
      progress: 0,
      started_at: undefined,
      last_activity_at: undefined,
      certificate_issued: undefined,
    });
  });

  it('clamps completed lessons to the total', () => {
    expect(
      buildCourseTrack(course, { ...track, completedLessons: 12 }, refs),
    ).toMatchObject({ completed_lessons: 8, progress: 100 });
  });

  it('titles the track by course and learner', () => {
    expect(courseTrackTitle(course, track)).toBe(
      'Leadership Foundations · user-1',
    );
  });
});

describe('buildEventAttendance', () => {
  const event = {
    userId: 'user-1',
    eventId: 'event-1',
    lessonTitle: 'Masterclass: Leading with Purpose',
    courseId: 'course-1',
    timeSpentSeconds: 2730,
  };

  it('sends Attended with minutes, cohort and enrollment for an ALP event', () => {
    expect(
      buildEventAttendance(course, event, {
        revUserId: 'don:revu',
        cohortId: 'don:cohort',
        enrollmentId: 'don:alpe',
      }),
    ).toEqual({
      rev_user: 'don:revu',
      external_id: 'user-1:event-1',
      aspire_user_id: 'user-1',
      program: 'ALP',
      aspire_cohort: 'don:cohort',
      alp_enrollment: 'don:alpe',
      event_id: 'event-1',
      event_name: 'Masterclass: Leading with Purpose',
      attendance_status: 'Attended',
      attended_minutes: 46,
    });
  });

  it('never sends event_date, event_type or other statuses', () => {
    const fields = buildEventAttendance(course, event, { revUserId: 'r' });
    expect(fields).not.toHaveProperty('event_date');
    expect(fields).not.toHaveProperty('event_type');
    expect(fields.attendance_status).toBe('Attended');
  });

  it('leaves attended_minutes out when no time was recorded', () => {
    expect(
      buildEventAttendance(
        course,
        { ...event, timeSpentSeconds: 0 },
        { revUserId: 'r' },
      ).attended_minutes,
    ).toBeUndefined();
  });

  it('an ELP event has no cohort or enrollment', () => {
    expect(
      buildEventAttendance(
        { ...course, cohortId: null, pathwayId: 'path-1' },
        event,
        { revUserId: 'r' },
      ),
    ).toMatchObject({
      program: 'ELP',
      aspire_cohort: undefined,
      alp_enrollment: undefined,
    });
  });
});
