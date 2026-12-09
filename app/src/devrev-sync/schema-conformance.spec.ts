import { readFileSync } from 'fs';
import { join } from 'path';
import {
  CourseSource,
  CourseTrackSource,
  FieldMap,
  buildCourse,
  buildCourseTrack,
  buildEventAttendance,
} from './lms-payloads';

/**
 * Every field each builder can send, checked against the DevRev schemas in
 * docs/devrev/schemas/aspire_course{,_track}.schema.json: the name exists and
 * isn't in deleted_fields, and the value has the schema's type. A failure
 * here is a field_not_in_schema or type error in DevRev.
 */

const SCHEMA_DIR = join(__dirname, '../../../docs/devrev/schemas');

interface SchemaField {
  name: string;
  field_type: string;
  base_type?: string;
  allowed_values?: string[];
  id_type?: string[];
}
interface Schema {
  leaf_type: string;
  fields: SchemaField[];
  deleted_fields?: string[];
}

const schema = (name: string): Schema =>
  JSON.parse(readFileSync(join(SCHEMA_DIR, `${name}.schema.json`), 'utf8'));

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

function violations(payload: FieldMap, target: Schema): string[] {
  const fields = new Map(target.fields.map((f) => [f.name, f]));
  const problems: string[] = [];
  for (const [name, value] of Object.entries(payload)) {
    if (value === undefined || value === null || value === '') continue;
    if (target.deleted_fields?.includes(name)) {
      problems.push(`${name} is a deleted field`);
      continue;
    }
    const field = fields.get(name);
    if (!field) {
      problems.push(`${name} is not in the ${target.leaf_type} schema`);
      continue;
    }
    const problem = typeProblem(field, value);
    if (problem) problems.push(`${name}: ${problem}`);
  }
  return problems;
}

function typeProblem(field: SchemaField, value: unknown): string | null {
  const type =
    field.field_type === 'array' ? field.base_type : field.field_type;
  const values = field.field_type === 'array' ? value : [value];
  if (!Array.isArray(values)) return `expected an array, got ${typeof value}`;
  for (const v of values) {
    switch (type) {
      case 'tokens':
      case 'text':
      case 'rich_text':
        if (typeof v !== 'string') return `expected a string, got ${typeof v}`;
        break;
      case 'bool':
        if (typeof v !== 'boolean')
          return `expected a boolean, got ${typeof v}`;
        break;
      case 'int':
        if (!Number.isInteger(v)) return `expected an int, got ${v}`;
        break;
      case 'double':
        if (typeof v !== 'number') return `expected a number, got ${typeof v}`;
        break;
      case 'date':
        if (typeof v !== 'string' || !DATE.test(v))
          return `expected YYYY-MM-DD, got ${v}`;
        break;
      case 'timestamp':
        if (typeof v !== 'string' || !TIMESTAMP.test(v))
          return `expected an ISO timestamp, got ${v}`;
        break;
      case 'id':
        if (typeof v !== 'string' || !v.startsWith('don:'))
          return `expected a DevRev ID, got ${v}`;
        break;
      case 'enum':
        if (!field.allowed_values?.includes(v as string))
          return `"${v}" is not one of ${JSON.stringify(field.allowed_values)}`;
        break;
      default:
        return `unhandled field type ${type}`;
    }
  }
  return null;
}

const USER_ID = '6f1c2a3b-0000-4000-8000-000000000001';
const COHORT_ID = 'c0000000-0000-4000-8000-000000000002';
const COURSE_ID = 'c0000000-0000-4000-8000-000000000003';
const REV_USER = 'don:identity:dvrv-in-1:devo/x:revu/1';
const COURSE = 'don:core:dvrv-in-1:devo/x:custom_object/aspire_course/1';
const COHORT = 'don:core:dvrv-in-1:devo/x:custom_object/aspire_cohort/1';

/** Sources with everything filled, so every field a builder can send is present. */
const alpCourse: CourseSource = {
  courseId: COURSE_ID,
  title: 'Leadership Foundations',
  active: true,
  cohortId: COHORT_ID,
  pathwayId: null,
  totalLessons: 7,
  ordering: 2,
  startDatetime: new Date('2026-10-01T00:00:00Z'),
  endDatetime: new Date('2026-12-31T00:00:00Z'),
};
const elpCourse: CourseSource = {
  ...alpCourse,
  cohortId: null,
  pathwayId: 'p0000000-0000-4000-8000-000000000004',
};
const completedTrack: CourseTrackSource = {
  userId: USER_ID,
  courseId: COURSE_ID,
  enrolledAt: new Date('2026-10-01T09:00:00Z'),
  status: 'completed',
  noOfLessons: 7,
  completedLessons: 7,
  startDatetime: new Date('2026-10-02T09:00:00Z'),
  endDatetime: new Date('2026-11-05T10:00:00Z'),
  lastAccessedDate: new Date('2026-11-05T10:00:00Z'),
  lastLessonActivityAt: new Date('2026-11-05T09:00:00Z'),
  certificateIssued: true,
};
const refs = { revUserId: REV_USER, courseId: COURSE, cohortId: COHORT };
const elpRefs = { revUserId: REV_USER, courseId: COURSE };

describe('DevRev schema conformance', () => {
  const course = schema('aspire_course');
  const track = schema('aspire_course_track');

  it('course: every field, ALP and ELP', () => {
    const alp = buildCourse(alpCourse, { cohortId: COHORT });
    expect(violations(alp, course)).toEqual([]);
    expect(
      Object.keys(alp)
        .filter((k) => alp[k] !== undefined)
        .sort(),
    ).toEqual(
      course.fields
        .map((f) => f.name)
        .filter((n) => n !== 'pathway_id')
        .sort(),
    );
    expect(violations(buildCourse(elpCourse, {}), course)).toEqual([]);
    expect(
      violations(buildCourse({ ...alpCourse, active: false }, {}), course),
    ).toEqual([]);
  });

  it('course_track: every field', () => {
    const payload = buildCourseTrack(alpCourse, completedTrack, refs);
    expect(violations(payload, track)).toEqual([]);
    expect(
      Object.keys(payload)
        .filter((k) => payload[k] !== undefined)
        .sort(),
    ).toEqual(
      track.fields
        .map((f) => f.name)
        .filter((n) => n !== 'pathway_id')
        .sort(),
    );
  });

  it('course_track: every status, and a learner with no track yet', () => {
    for (const status of [
      'not_started',
      'started',
      'incomplete',
      'submitted',
      'completed',
      'not_eligible',
      null,
    ]) {
      const payload = buildCourseTrack(
        elpCourse,
        { ...completedTrack, status, completedLessons: 3 },
        elpRefs,
      );
      expect(violations(payload, track)).toEqual([]);
    }
  });

  it('event_attendance: every field the LMS sends, ALP and ELP', () => {
    const events = schema('event_attendance');
    const event = {
      userId: USER_ID,
      eventId: 'e0000000-0000-4000-8000-000000000005',
      lessonTitle: 'Leading with Purpose',
      courseId: COURSE_ID,
      timeSpentSeconds: 3600,
    };
    const alp = buildEventAttendance(alpCourse, event, {
      revUserId: REV_USER,
      cohortId: COHORT,
      enrollmentId: 'don:core:dvrv-in-1:devo/x:custom_object/alp_enrollment/1',
    });
    expect(violations(alp, events)).toEqual([]);
    // Only the fields the LMS can't know are missing.
    expect(
      events.fields
        .map((f) => f.name)
        .filter((n) => alp[n] === undefined)
        .sort(),
    ).toEqual(['event_date', 'event_type']);
    expect(
      violations(
        buildEventAttendance(elpCourse, event, { revUserId: REV_USER }),
        events,
      ),
    ).toEqual([]);
    const idType = (name: string) =>
      events.fields.find((f) => f.name === name)?.id_type;
    expect(idType('alp_enrollment')).toEqual(['custom_object.alp_enrollment']);
    expect(idType('aspire_cohort')).toEqual(['custom_object.aspire_cohort']);
  });

  it('references point at the right record types', () => {
    const idType = (name: string) =>
      track.fields.find((f) => f.name === name)?.id_type;
    expect(idType('rev_user')).toEqual(['revu']);
    expect(idType('course')).toEqual(['custom_object.aspire_course']);
    expect(idType('aspire_cohort')).toEqual(['custom_object.aspire_cohort']);
    expect(
      course.fields.find((f) => f.name === 'aspire_cohort')?.id_type,
    ).toEqual(['custom_object.aspire_cohort']);
  });

  it('the checker itself catches unknown and mistyped fields', () => {
    expect(
      violations(
        { course_title: 'x', progress: 33.3, start_date: '10/02/2026' },
        { ...course, fields: [...course.fields, ...track.fields] },
      ),
    ).toEqual([
      'course_title is not in the aspire_course schema',
      'progress: expected an int, got 33.3',
      'start_date: expected YYYY-MM-DD, got 10/02/2026',
    ]);
  });
});
