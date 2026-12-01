import { readFileSync } from 'fs';
import { join } from 'path';
import {
  CohortSource,
  FieldMap,
  buildAlpEnrollment,
  buildElpPathway,
  cohortKeyFields,
} from './lms-payloads';

/**
 * Every field each builder can send, checked against the final DevRev schemas
 * in docs/devrev/schemas (copied from the user service's
 * docs/devrev/schemas/devrev-final-schema): the name exists and isn't in
 * deleted_fields, and the value has the schema's type. A failure here is a
 * field_not_in_schema or type error in DevRev.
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
const REV_USER = 'don:identity:dvrv-in-1:devo/x:revu/1';
const COHORT = 'don:core:dvrv-in-1:devo/x:custom_object/aspire_cohort/1';

/** A cohort with every source filled, so every field the builder can send is present. */
const cohortSource: CohortSource = {
  cohortId: COHORT_ID,
  courses: [
    {
      courseId: 'a',
      noOfLessons: 7,
      completedLessons: 7,
      trackStatus: 'completed',
      lastAccessedDate: new Date('2026-11-01T10:00:00Z'),
      endDatetime: new Date('2026-11-01T10:00:00Z'),
      lastLessonActivityAt: new Date('2026-11-02T10:00:00Z'),
    },
    {
      courseId: 'b',
      noOfLessons: 3,
      completedLessons: 3,
      trackStatus: 'completed',
      lastAccessedDate: null,
      endDatetime: new Date('2026-11-05T10:00:00Z'),
      lastLessonActivityAt: null,
    },
  ],
  quizLessons: [{ lessonId: 'q', totalMarks: 3, passingMarks: null }],
  quizAttempts: [
    { lessonId: 'q', attempt: 1, status: 'completed', score: 1 },
    { lessonId: 'q', attempt: 2, status: 'completed', score: 2 },
  ],
  finalAssessment: { lessonId: 'f', totalMarks: 30, passingMarks: 18 },
  finalAttempts: [
    { lessonId: 'f', attempt: 1, status: 'completed', score: 23 },
  ],
};

describe('DevRev schema conformance', () => {
  const cohort = schema('aspire_cohort');
  const enrollment = schema('alp_enrollment');
  const pathway = schema('elp_pathway');

  it('alp_enrollment: every LMS field', () => {
    const payload = buildAlpEnrollment(
      USER_ID,
      cohortSource,
      { revUserId: REV_USER, cohortId: COHORT },
      60,
    );
    const sent = Object.entries(payload).filter(([, v]) => v !== undefined);
    expect(sent.map(([k]) => k).sort()).toEqual(
      [
        'rev_user',
        'aspire_cohort',
        'external_id',
        'aspire_user_id',
        'alp_progress',
        'last_activity_at',
        'required_modules_complete',
        'completion_date',
        'final_assessment_score',
        'final_assessment_passed',
        'quiz_avg_score',
        'quiz_total_attempts',
      ].sort(),
    );
    expect(violations(payload, enrollment)).toEqual([]);
  });

  it('alp_enrollment: a fractional progress is still an int', () => {
    const payload = buildAlpEnrollment(
      USER_ID,
      {
        ...cohortSource,
        courses: [
          { ...cohortSource.courses[0], noOfLessons: 3, completedLessons: 1 },
        ],
      },
      { revUserId: REV_USER, cohortId: COHORT },
      60,
    );
    expect(violations(payload, enrollment)).toEqual([]);
  });

  it('elp_pathway: every LMS field', () => {
    const payload = buildElpPathway(
      USER_ID,
      'career_launch',
      { pathwayId: 'p', tenantId: null, courses: cohortSource.courses },
      { revUserId: REV_USER },
    );
    expect(violations(payload, pathway)).toEqual([]);
  });

  it('aspire_cohort: key-fields-only parent', () => {
    expect(violations(cohortKeyFields(COHORT_ID), cohort)).toEqual([]);
  });

  it('parent references point at the right record types', () => {
    const idType = (target: Schema, name: string) =>
      target.fields.find((f) => f.name === name)?.id_type;
    expect(idType(enrollment, 'rev_user')).toEqual(['revu']);
    expect(idType(enrollment, 'aspire_cohort')).toEqual([
      'custom_object.aspire_cohort',
    ]);
    expect(idType(pathway, 'rev_user')).toEqual(['revu']);
  });

  it('the checker itself catches unknown and mistyped fields', () => {
    expect(
      violations(
        {
          cohort: 'ALP-2026-C2',
          alp_progress: 33.3,
          completion_date: '10/02/2026',
        },
        enrollment,
      ),
    ).toEqual([
      'cohort is not in the alp_enrollment schema',
      'alp_progress: expected an int, got 33.3',
      'completion_date: expected YYYY-MM-DD, got 10/02/2026',
    ]);
  });
});
