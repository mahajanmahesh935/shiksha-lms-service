# DevRev sync (LMS service)

Keeps DevRev in step with the learning data this service owns. It follows the user
service's DevRev sync (`user-microservice/src/devrev-sync`): same environment variables,
same keys, same write pattern, same admin endpoints. The final schemas are copied into
[docs/devrev/schemas](../../../docs/devrev/schemas) from the user service's
`docs/devrev/schemas/devrev-final-schema/schemas`.

The LMS writes **its own fields** of two records the user service also writes:
`alp_enrollment` and `elp_pathway`. Fields owned by the user service (application status,
lifecycle stage, pathway status, …) are never sent, not even empty. The LMS never writes
Rev Users or `aspire_cohort` records; it only looks them up for the reference fields.
This service never changes DevRev schemas.

Off unless `DEVREV_SYNC_ENABLED=true`. Nothing connects to Redis while it is off.

## How it works

Hooks on the write paths add a job to a BullMQ queue (`devrev-sync-lms-service`, named
apart from the user service's queue). A hook never throws into the request and is never
awaited.

**Hooks** (all queue `learner:{userId}`)

| Where | Why |
| --- | --- |
| `tracking.service`: `startLessonAttempt`, `manageLessonAttempt`, `updateProgress`, `updateEventProgress` | `last_activity_at`, quiz attempts |
| `tracking.service`: `updateCourseAndModuleTracking` | progress and completion. Also covers final-assessment results from `aspire-leader` update-test-progress, which goes through it |
| `tracking.service`: `updateCourseTracking` | course status set directly |
| `enrollments.service`: `enrollSingleCourse` (also `enrollByCohort`), `update`, `hardDelete` | which courses count |
| `recalculate-progress-queue.service`: end of a job | every learner of the recalculated course |

Lesson progress is saved often, so changes inside the debounce window (30 s) collapse into
one job. A change while that learner's job runs schedules exactly one follow-up job. Jobs
carry only the userId and re-read the database when they run.

**Which courses count.** A course belongs to an ALP cohort through
`course.params.cohortId` and to an ELP pathway through `course.params.pathwayId`. Only
published courses the learner has a published enrollment in are counted.

**Records**

| Record | Key ([devrev-keys.ts](devrev-keys.ts), same as the user service) | Fields the LMS sends |
| --- | --- | --- |
| `alp_enrollment` | `ALPE:{userId}:{cohortId}` | `rev_user`, `aspire_cohort`, `external_id`, `aspire_user_id`, and `alp_progress`, `last_activity_at`, `required_modules_complete`, `completion_date`, `final_assessment_score`, `final_assessment_passed`, `quiz_avg_score`, `quiz_total_attempts` |
| `elp_pathway` | `ELPP:{userId}:{pathways.key}` | `rev_user`, `external_id`, `aspire_user_id`, `pathway_code`, and `progress`, `last_activity_at` |

`pathways.key` lives in the user service. [pathway-key.resolver.ts](pathway-key.resolver.ts)
reads it from `GET {USER_SERVICE_URL}/pathway/{pathwayId}` (with
`USER_SERVICE_ACCESS_TOKEN` and the course's tenant) and caches it, unless
`DEVREV_PATHWAY_KEY_MAP` has it.

**Field rules** ([lms-payloads.ts](lms-payloads.ts), pure and unit-tested)

| Field | Rule |
| --- | --- |
| `alp_progress`, `progress` | Σ `course_track.completedLessons` ÷ Σ `noOfLessons` over the cohort's (pathway's) courses, 0–100, rounded. `noOfLessons` counts published lessons with `considerForPassing`. Not sent when there is nothing to count |
| `last_activity_at` | Newest `course_track.lastAccessedDate` or `lesson_track.updatedAt` in those courses |
| `required_modules_complete` | The same rule as the pathway gate and the completion popup ([required-courses.util.ts](../tracking/required-courses.util.ts)): every course completed, courses with no countable lessons skipped, a course with no track blocks, at least one completed |
| `completion_date` | When `required_modules_complete`: the newest `course_track.endDatetime` of the completed courses |
| `quiz_total_attempts` | `lesson_track` rows with status `submitted` or `completed` on published top-level lessons with `subFormat = quiz`, retakes included. 0 when the cohort has quizzes but none was taken; not sent when it has none |
| `quiz_avg_score` | Mean of those attempts as `score ÷ totalMarks × 100`. Quizzes without `totalMarks` don't count |
| `final_assessment_*` | The final assessment is the published top-level `subFormat = assessment` lesson in the cohort's last course (highest `course.ordering`), last by lesson ordering. Any `completed` attempt → passed, best completed score. Else a `submitted` attempt with score > 0 (reviewed, failed) → best score, passed if it still reaches the pass mark (`passingMarks`, or `DEVREV_FINAL_ASSESSMENT_PASS_PERCENT`). Else nothing is sent: not taken, or not reviewed yet |

**Write pattern** ([devrev-record.service.ts](devrev-record.service.ts))

1. **Parents first.** The Rev User is found by `rev-users.list {external_ref}` and the
   cohort by `custom-objects.list` on `tnt__external_id`; both IDs are stored in
   `DevRevSync`. If a parent is missing, the record waits (row `FAILED`, "waiting for
   parent") and is retried: the user service creates parents. With
   `DEVREV_SYNC_CREATE_PARENTS=true` the LMS creates a key-fields-only stub instead, which
   the user service fills in on its next sync.
2. **Each record** is looked up by `tnt__external_id` (usually the user service created
   it) and updated with `custom-objects.update`, sending only the LMS fields and no
   title. If it doesn't exist it is created with `custom-objects.create`, its
   `unique_key` and a placeholder title `{userId} · {cohortId}` (the user service sets the
   real one). A 409 on create means it was created meanwhile: it is found and updated.
3. The DevRev ID and a payload hash are stored in `DevRevSync`; an unchanged payload makes
   no call.

## Configuration

Same names and defaults as the user service unless noted.

| Variable | Default | Purpose |
| --- | --- | --- |
| `DEVREV_SYNC_ENABLED` | `false` | Master switch |
| `DEVREV_SYNC_DRY_RUN` | `false` | Log request bodies instead of calling DevRev. Rows get status `DRY_RUN`; no DevRev IDs are stored |
| `DEVREV_SYNC_ALP_ENROLLMENT` | `true` | Switch for `alp_enrollment` |
| `DEVREV_SYNC_ELP_PATHWAY` | `true` | Switch for `elp_pathway` |
| `DEVREV_SYNC_CREATE_PARENTS` | **`false`** | Create a missing Rev User or `aspire_cohort` with key fields only. Off here because the user service owns them |
| `DEVREV_BASE_URL` | `https://api.devrev.ai` | Public API only |
| `DEVREV_API_TOKEN` | — | DevRev token (`DEVREV_TOKEN` is read as a fallback). Required unless dry-run |
| `DEVREV_SYNC_COHORT_ALLOWLIST` | empty | Comma-separated cohort IDs for a phased rollout. Empty = all. While set, pathways are not synced (ELP has no cohort) |
| `DEVREV_SYNC_CONCURRENCY` | `2` | Worker concurrency |
| `DEVREV_SYNC_RATE_PER_SEC` | `5` | Jobs per second. DevRev's limit is shared with the user and assessment services |
| `DEVREV_SYNC_MAX_ATTEMPTS` | `5` | Job attempts; backoff 5s, 10s, 20s, 40s |
| `DEVREV_SYNC_DEBOUNCE_MS` | `30000` | Delay that collapses bursts of changes |
| `DEVREV_SYNC_TIMEOUT_MS` | `15000` | Per-request timeout (DevRev and the pathway lookup) |
| `DEVREV_FINAL_ASSESSMENT_PASS_PERCENT` | `60` | LMS only. Pass mark when the final assessment lesson has no `passingMarks` |
| `DEVREV_PATHWAY_KEY_MAP` | `{}` | LMS only. JSON `{ "<pathwayId>": "<pathways.key>" }`, checked before the user service |
| `USER_SERVICE_URL`, `USER_SERVICE_ACCESS_TOKEN` | existing | For the pathway key lookup |

Redis comes from the existing `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD` and `REDIS_DB`.

**Staging example:**

```
DEVREV_SYNC_ENABLED=true
DEVREV_SYNC_DRY_RUN=true
DEVREV_SYNC_COHORT_ALLOWLIST=<one test cohort id>
```

## Database

`synchronize` is off and this service has no migrations, so run
[docs/devrev/devrev-sync.sql](../../../docs/devrev/devrev-sync.sql) against the LMS
database before enabling the sync. Same table as the user service's, in the LMS database,
plus a `pathwayId` column and without the unused `linked` column.

## Failures

Same as the user service:

- **5xx and network errors** are retried twice in place, then by the queue with backoff.
- **429:** the job waits for `Retry-After` (30 s if absent) **without using up an attempt**.
- **Schema errors** (`field_not_in_schema`, invalid enum, `unexpected_id_type`, "No tenant
  fragment found") and other 4xx fail at once; the row is `REJECTED`. Fix the cause, then
  call `POST /resync`.
- **Missing parent** or **pathway key not found**: retried.
- **Retries:** `cron/retry-failed` re-queues learners with a `FAILED` row (never
  `REJECTED`), for up to 3 more rounds after the job's own attempts.
- DevRev's own error text is never stored or logged, because it can quote the values sent.

## Endpoints (prefix `{API_PREFIX}/devrev-sync`)

| Endpoint | Purpose |
| --- | --- |
| `POST /resync` with `{ "userId" }`, `{ "cohortId" }` or `{ "pathwayId" }` | Re-send a learner, or every learner of a cohort or pathway, in full, ignoring the "unchanged" check |
| `POST /backfill` with `{ "cohortId" }` or `{ "pathwayId" }`, `"dryRun"?` | Queue every learner of a cohort or pathway. Hashes are kept, so a repeat only sends what changed. Run it **after** the user service's backfill of the same cohort, so the parents exist |
| `GET /status?cohortId=` | Counts by record type and status, queue counts, the latest 50 `FAILED` or `REJECTED` records |
| `POST /cron/retry-failed` | Re-queue learners with a `FAILED` record, e.g. every 15 minutes |

Like the other LMS endpoints, these rely on the gateway for authentication.

## Tests

`npx jest src/devrev-sync`. [schema-conformance.spec.ts](schema-conformance.spec.ts) checks
every field each builder can send against `docs/devrev/schemas/*.schema.json`.
[devrev-keys.spec.ts](devrev-keys.spec.ts) pins the keys shared with the user service.

## Not covered yet

- **LMS-owned fields with no agreed rule:**
  - `orientation_progress`, `orientation_completed_date`, `is_enrolled`: the LMS has no
    marker for which course is orientation.
  - `engagement_level`: no High/Low thresholds defined.
  - `lifecycle_stage` after Shortlisted (Enrolled - Not Started, In Progress, Completed,
    Passed, Failed - …): needs orientation, and the masterclass requirement for
    Passed / Failed - Masterclass.
- **Fields of other services:** masterclass counts, `assignments_submitted`, `eop_*`,
  `is_latest_attempt`, `withdrawal_date`; `alp_assignment`, `alp_assignment_response`,
  `event_attendance`, `elp_survey_response`.
- **Deletions:** a deleted enrollment drops out of the counts on the next sync, but a
  record whose last course is removed is left in DevRev as last synced.
- **Clearing a field:** empty values are never sent, so a value that becomes empty stays in
  DevRev.
- A pathway-only learner whose Rev User is missing is retried by the job's own attempts,
  but gets no `FAILED` row for `cron/retry-failed` (its key needs the pathway lookup).
