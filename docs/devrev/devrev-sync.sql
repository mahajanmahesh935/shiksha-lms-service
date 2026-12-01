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
  "payloadHash"   varchar(64),
  "status"        varchar(16) NOT NULL DEFAULT 'PENDING',
  "attempts"      integer NOT NULL DEFAULT 0,
  "lastError"     text,
  "lastSyncedAt"  timestamptz,
  "createdAt"     timestamptz NOT NULL DEFAULT now(),
  "updatedAt"     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_devrev_sync_key UNIQUE ("leafType", "externalId")
);

CREATE INDEX IF NOT EXISTS idx_devrev_sync_status ON public."DevRevSync" ("status", "updatedAt");
CREATE INDEX IF NOT EXISTS idx_devrev_sync_user   ON public."DevRevSync" ("userId");
CREATE INDEX IF NOT EXISTS idx_devrev_sync_cohort ON public."DevRevSync" ("cohortId");
