# DevRev sync (LMS service)

Keeps DevRev in step with the LMS's courses and learners' course progress. It follows the
user service's DevRev sync (`user-microservice/src/devrev-sync`): same environment
variables, same write pattern, same admin endpoints.

The LMS writes three DevRev records:

| DevRev record | LMS table | One record per |
| --- | --- | --- |
| `aspire_course` (Aspire Course) | `courses` | course |
| `aspire_course_track` (Aspire Course Track) | `user_enrollments` + `course_track` | learner × course they are enrolled in |
| `event_attendance` (Attended only, see [Event attendance](#event-attendance)) | event lessons + `lesson_track` | learner × event they attended |

Their schemas are [aspire_course.schema.json](../../../docs/devrev/schemas/aspire_course.schema.json)
and [aspire_course_track.schema.json](../../../docs/devrev/schemas/aspire_course_track.schema.json).
They have to be created in DevRev before the sync is turned on.

The LMS writes nothing else. The user service owns Rev Users, `aspire_cohort`,
`alp_enrollment` and `elp_pathway`; the LMS only looks up the Rev User, the
`aspire_cohort` and the `alp_enrollment` to fill the reference fields.

Off unless `DEVREV_SYNC_ENABLED=true`. Nothing connects to Redis while it is off.

## Which courses

Courses that belong to a cohort or a pathway:

- `course.params.cohortId` set → an **ALP** course: `program = ALP`, `cohort_id`, and an
  `aspire_cohort` reference.
- `course.params.pathwayId` set → an **ELP** course: `program = ELP`, `pathway_id`.

A published course is `status = Active`. Once it is unpublished or deleted (archived) in
the LMS, its record becomes `Unpublished` instead of being deleted, so learner history
stays. A course that was never synced while published is not created as Unpublished.

An `aspire_course_track` is sent for each learner with a published enrollment in a
published course, including learners who haven't opened it yet (status Not Started).

## How it works

Hooks on the write paths add a job to a BullMQ queue (`devrev-sync-lms-service`). A hook
never throws into the request and is never awaited. Changes inside the debounce window
(30 s) collapse into one job; each job re-reads the database when it runs.

**Course jobs** (`course:{courseId}`): the `aspire_course` record only.

| Where | Why |
| --- | --- |
| `courses.service`: `create`, `update` | new course; name, dates, cohort/pathway or status changed |
| `courses.service`: `remove` (archive) | status Unpublished |
| `courses.service`: `updateCoursesOrder` | `ordering` |
| `recalculate-progress-queue.service`: end of a job | `total_lessons` |

**Learner jobs** (`learner:{userId}`): every course the learner is enrolled in, then their
course tracks, then the events they attended.

| Where | Why |
| --- | --- |
| `tracking.service`: `startLessonAttempt`, `manageLessonAttempt`, `updateProgress` | `last_activity_at`, lesson counts |
| `tracking.service`: `updateEventProgress` (`PATCH /tracking/event/:eventId`) | event attendance, lesson counts |
| `tracking.service`: `updateCourseAndModuleTracking` | progress and completion, including results from `aspire-leader` update-test-progress |
| `tracking.service`: `updateCourseTracking` | course status set directly |
| `enrollments.service`: `enrollSingleCourse` (also `enrollByCohort`), `update`, `hardDelete` | new or changed enrollments |
| `recalculate-progress-queue.service`: end of a job | every learner of the course |

**A learner job**, for each of their courses:

1. **Cohort** (ALP only). The `aspire_cohort` is found by `custom-objects.list` on
   `tnt__external_id = cohortId`; each cohort is looked up once per job and its DevRev ID
   is stored.
2. **Course.** The `aspire_course` is looked up by `tnt__external_id`, created if DevRev
   doesn't have it, and updated if its fields changed. This doesn't depend on the
   learner, so it happens even if the learner's Rev User is missing.
3. **Rev User.** Found by `rev-users.list {external_ref: userId}`.
4. **Course track**, referencing all three, created or updated the same way.

If the Rev User or the cohort is missing, the records that need it are skipped: no row,
no failed job, no retry. The job ends as `skipped` with the reason. The user service
creates them; after its backfill, run this service's backfill (or the learner's next
change syncs them). With
`DEVREV_SYNC_CREATE_PARENTS=true` the LMS creates a key-fields-only Rev User or cohort
instead, which the user service fills in on its next sync. A track whose course failed is
skipped until the retry.

The DevRev IDs and a hash of each payload are stored in `DevRevSync`, so an unchanged record
makes no call. Every update sends the title and all fields; the LMS owns these records.

**Keys** ([devrev-keys.ts](devrev-keys.ts)):

| Record | `external_id` | `unique_key` |
| --- | --- | --- |
| `aspire_course` | `{courseId}` | `CRSE:{courseId}` |
| `aspire_course_track` | `{userId}:{courseId}` | `CRST:{userId}:{courseId}` |
| `aspire_cohort` (lookup) | `{cohortId}` | `COHT:{cohortId}`, as in the user service |

## Event attendance

An event appears in a course as a lesson with `format = event` whose `media.source` is the
event service's eventId. When a learner attends, the event service calls
`PATCH /tracking/event/:eventId`, which marks their `lesson_track` completed (with the time
spent) and queues the learner. The learner job then writes one `event_attendance` record
per attended event:

| Field | Source |
| --- | --- |
| `rev_user` | The learner's Rev User |
| `external_id`, `aspire_user_id`, `event_id` | `{userId}:{eventId}`, userId, `media.source`; unique_key `EVNT:{userId}:{eventId}` |
| `program` | From the course: ALP (`params.cohortId`) or ELP (`params.pathwayId`) |
| `aspire_cohort` | ALP only: the cohort's `aspire_cohort` |
| `alp_enrollment` | ALP only: the learner's `alp_enrollment` (`ALPE:{userId}:{cohortId}`, created by the user service). Optional: left out if it isn't in DevRev yet, and added on a later sync once it is |
| `event_name` | The event lesson's title |
| `attendance_status` | Always `Attended` |
| `attended_minutes` | The most `lesson_track.timeSpent` among completed attempts ÷ 60, rounded. Left out when 0 |

**Not sent**, because the LMS doesn't know them: `event_date`, `event_type`, and the statuses
Enrolled, No-show and Cancelled. Events that aren't lessons in a cohort or pathway course
are never synced from here. It runs whenever the sync runs (`DEVREV_SYNC_ENABLED`).

## Field rules

[lms-payloads.ts](lms-payloads.ts), pure and unit-tested.

**`aspire_course`**

| Field | Source |
| --- | --- |
| `course_id`, `course_name`, `ordering`, `start_date`, `end_date` | `courses` |
| `aspire_cohort` | DevRev ID of the cohort's `aspire_cohort` (ALP) |
| `program` | ALP if `params.cohortId`, else ELP |
| `cohort_id`, `pathway_id` | `params.cohortId`, `params.pathwayId` |
| `status` | Active if `courses.status = published`, else Unpublished |
| `total_lessons` | Published top-level lessons with `considerForPassing = true` |

**`aspire_course_track`**

| Field | Source |
| --- | --- |
| `rev_user`, `course`, `aspire_cohort` | DevRev IDs of the Rev User, the `aspire_course` and (ALP) the `aspire_cohort` |
| `aspire_user_id`, `course_id`, `program`, `cohort_id`, `pathway_id` | Copied for filtering without a join |
| `status` | `course_track.status` (Not Started, Started, Incomplete, Submitted, Completed, Not Eligible). Not Started when there is no `course_track` row |
| `completed_lessons`, `total_lessons` | `course_track.completedLessons` / `noOfLessons`, what the learner sees. Without a row: 0 of the course's total |
| `progress` | completed ÷ total × 100, rounded. Not sent when the total is 0 |
| `certificate_issued` | `course_track.certificateIssued` |
| `enrolled_at` | `user_enrollments.enrolledAt` |
| `started_at` | `course_track.startDatetime` |
| `completed_at` | `course_track.endDatetime`, only while the status is Completed |
| `last_activity_at` | Newer of `course_track.lastAccessedDate` and the latest `lesson_track.updatedAt` in the course |

## Configuration

Same names and defaults as the user service.

| Variable | Default | Purpose |
| --- | --- | --- |
| `DEVREV_SYNC_ENABLED` | `false` | Master switch |
| `DEVREV_SYNC_DRY_RUN` | `false` | Log request bodies instead of calling DevRev. Rows get status `DRY_RUN`; no DevRev IDs are stored. Lookups come back empty, so Rev Users and cohorts get placeholder IDs |
| `DEVREV_SYNC_CREATE_PARENTS` | `false` | Create a missing Rev User or `aspire_cohort` with key fields only. Off because the user service owns them. (A missing `aspire_course` is always created.) |
| `DEVREV_BASE_URL` | `https://api.devrev.ai` | Public API only |
| `DEVREV_API_TOKEN` | — | DevRev token (`DEVREV_TOKEN` is read as a fallback). Required unless dry-run |
| `DEVREV_SYNC_COHORT_ALLOWLIST` | empty | Comma-separated cohort IDs for a phased rollout. Empty = all. While set, ELP (pathway) courses are not synced |
| `DEVREV_SYNC_CONCURRENCY` | `2` | Worker concurrency |
| `DEVREV_SYNC_RATE_PER_SEC` | `5` | Jobs per second. DevRev's limit is shared with the user and assessment services |
| `DEVREV_SYNC_MAX_ATTEMPTS` | `5` | Job attempts; backoff 5s, 10s, 20s, 40s |
| `DEVREV_SYNC_DEBOUNCE_MS` | `30000` | Delay that collapses bursts of changes |
| `DEVREV_SYNC_TIMEOUT_MS` | `15000` | Per-request timeout |

Redis comes from the existing `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD` and `REDIS_DB`.

## Database

`synchronize` is off and this service has no migrations, so run
[docs/devrev/devrev-sync.sql](../../../docs/devrev/devrev-sync.sql) against the LMS
database before enabling the sync. It also adds the `courseId` column to a table created
by the earlier version of the script.

## Failures

- **5xx and network errors** are retried twice in place, then by the queue with backoff.
- **429:** the job waits for `Retry-After` (30 s if absent) **without using up an attempt**.
- **Schema errors** (`field_not_in_schema`, invalid enum, `unexpected_id_type`, "No tenant
  fragment found") and other 4xx fail at once; the row is `REJECTED`. Fix the cause, then
  call `POST /resync`. "No tenant fragment found" means the schema isn't in DevRev yet.
- **Missing Rev User or cohort:** retried.
- **Retries:** `cron/retry-failed` re-queues learners and courses with a `FAILED` row
  (never `REJECTED`), for up to 3 more rounds after the job's own attempts.
- DevRev's own error text is never stored or logged, because it can quote the values sent.

## Endpoints (prefix `{API_PREFIX}/devrev-sync`)

| Endpoint | Purpose |
| --- | --- |
| `POST /resync` with one of `{ "userId" }`, `{ "courseId" }`, `{ "cohortId" }`, `{ "pathwayId" }` | Re-send in full, ignoring the "unchanged" check: the learner's tracks and event attendance, or a course, cohort or pathway with all its learners |
| `POST /backfill` with one of `{ "courseId" }`, `{ "cohortId" }`, `{ "pathwayId" }`, `"dryRun"?` | Queue every learner of a course, cohort or pathway. Hashes are kept, so a repeat only sends what changed. Run it **after** the user service's backfill, so Rev Users and cohorts exist |
| `GET /status?cohortId=&courseId=` | Counts by record type and status, queue counts, the latest 50 `FAILED` or `REJECTED` records |
| `POST /cron/retry-failed` | Re-queue learners and courses with a `FAILED` record, e.g. every 15 minutes |

Like the other LMS endpoints, these rely on the gateway for authentication.

## Tests

`npx jest src/devrev-sync`. [schema-conformance.spec.ts](schema-conformance.spec.ts) checks
every field each builder can send against the two schema files.
[devrev-keys.spec.ts](devrev-keys.spec.ts) pins the keys.

## Not covered yet

- **Learners of an unpublished course:** their tracks are left as last synced (the course
  record shows Unpublished).
- **Removed enrollments** are left in DevRev as last synced.
- **Clearing a field:** empty values are never sent, so a value that becomes empty stays in
  DevRev.
- **Bulk course changes outside the course service** (direct SQL, imports) aren't hooked;
  use `POST /resync {"courseId"}`.
