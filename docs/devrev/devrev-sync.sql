-- DevRev sync state for the LMS service (see app/src/devrev-sync/README.md).
-- synchronize is off and the service has no migrations, so run this by hand
-- against the LMS database before setting DEVREV_SYNC_ENABLED=true.

CREATE TABLE IF NOT EXISTS public."DevRevSync" (
  "devRevSyncId"  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "leafType"      varchar(64)  NOT NULL,
  "externalId"    varchar(255) NOT NULL,
  "uniqueKey"     varchar(255),
  "devrevId"      varchar(255),
  "userId"        uuid NOT NULL,
  "cohortId"      uuid,
  "pathwayId"     uuid,
  "courseId"      uuid,
  "payloadHash"   varchar(64),
  "status"        varchar(16) NOT NULL DEFAULT 'PENDING',
  "attempts"      integer NOT NULL DEFAULT 0,
  "lastError"     text,
  "lastSyncedAt"  timestamptz,
  "createdAt"     timestamptz NOT NULL DEFAULT now(),
  "updatedAt"     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_devrev_sync_key UNIQUE ("leafType", "externalId")
);

-- For a table created from the earlier version of this script (no courseId).
ALTER TABLE public."DevRevSync" ADD COLUMN IF NOT EXISTS "courseId" uuid;

CREATE INDEX IF NOT EXISTS idx_devrev_sync_status ON public."DevRevSync" ("status", "updatedAt");
CREATE INDEX IF NOT EXISTS idx_devrev_sync_user   ON public."DevRevSync" ("userId");
CREATE INDEX IF NOT EXISTS idx_devrev_sync_cohort ON public."DevRevSync" ("cohortId");
CREATE INDEX IF NOT EXISTS idx_devrev_sync_course ON public."DevRevSync" ("courseId");

-- Rows from earlier versions of the sync (alp_enrollment, elp_pathway, and the
-- draft course / course_track names) are no longer used. Optional clean-up:
-- DELETE FROM public."DevRevSync" WHERE "leafType" IN ('alp_enrollment', 'elp_pathway', 'course', 'course_track');
