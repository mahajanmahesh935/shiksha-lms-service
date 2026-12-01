import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export enum DevRevSyncStatus {
  PENDING = 'PENDING',
  SYNCED = 'SYNCED',
  /** Failed in a way retrying can fix (network, 429, 5xx, database, parent missing). */
  FAILED = 'FAILED',
  /**
   * DevRev refused the write (schema error, invalid enum, other 4xx).
   * Never retried automatically: fix the cause, then resync.
   */
  REJECTED = 'REJECTED',
  SKIPPED = 'SKIPPED',
  DRY_RUN = 'DRY_RUN',
}

/**
 * DevRev record types. The LMS writes alp_enrollment and elp_pathway; it only
 * looks up rev_user and aspire_cohort, which the user service owns, to fill
 * the reference fields.
 */
export enum DevRevLeafType {
  REV_USER = 'rev_user',
  ASPIRE_COHORT = 'aspire_cohort',
  ALP_ENROLLMENT = 'alp_enrollment',
  ELP_PATHWAY = 'elp_pathway',
}

/**
 * One row per DevRev record this service writes or looks up: maps our key to
 * the DevRev ID and holds the sync state. Lets an update go straight to
 * custom-objects.update and skips calls when the payload hasn't changed.
 *
 * Same shape as the user service's DevRevSync table, but in the LMS database.
 * synchronize is off and this service has no migrations, so the table is
 * created by hand (also in docs/devrev/devrev-sync.sql):
 *
 *   CREATE TABLE IF NOT EXISTS public."DevRevSync" (
 *     "devRevSyncId"  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 *     "leafType"      varchar(64)  NOT NULL,
 *     "externalId"    varchar(255) NOT NULL,
 *     "uniqueKey"     varchar(255),
 *     "devrevId"      varchar(255),
 *     "userId"        uuid NOT NULL,
 *     "cohortId"      uuid,
 *     "pathwayId"     uuid,
 *     "payloadHash"   varchar(64),
 *     "status"        varchar(16) NOT NULL DEFAULT 'PENDING',
 *     "attempts"      integer NOT NULL DEFAULT 0,
 *     "lastError"     text,
 *     "lastSyncedAt"  timestamptz,
 *     "createdAt"     timestamptz NOT NULL DEFAULT now(),
 *     "updatedAt"     timestamptz NOT NULL DEFAULT now(),
 *     CONSTRAINT uq_devrev_sync_key UNIQUE ("leafType", "externalId")
 *   );
 *   CREATE INDEX IF NOT EXISTS idx_devrev_sync_status ON public."DevRevSync" ("status", "updatedAt");
 *   CREATE INDEX IF NOT EXISTS idx_devrev_sync_user   ON public."DevRevSync" ("userId");
 *   CREATE INDEX IF NOT EXISTS idx_devrev_sync_cohort ON public."DevRevSync" ("cohortId");
 */
@Entity('DevRevSync')
@Index('uq_devrev_sync_key', ['leafType', 'externalId'], { unique: true })
export class DevRevSync {
  @PrimaryGeneratedColumn('uuid')
  devRevSyncId: string;

  @Column({ type: 'varchar', length: 64 })
  leafType: DevRevLeafType;

  /** Our key (devrev-keys.ts): userId, cohortId, "{userId}:{cohortId}" or "{userId}:{pathwayKey}". */
  @Column({ type: 'varchar', length: 255 })
  externalId: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  uniqueKey: string | null;

  /** don:... once created or found in DevRev. */
  @Column({ type: 'varchar', length: 255, nullable: true })
  devrevId: string | null;

  /** The learner; NO_USER_ID for aspire_cohort rows. */
  @Column({ type: 'uuid' })
  userId: string;

  @Column({ type: 'uuid', nullable: true })
  cohortId: string | null;

  /** user-service pathways.id, for elp_pathway rows. */
  @Column({ type: 'uuid', nullable: true })
  pathwayId: string | null;

  /** sha256 of the last payload sent; unchanged payloads skip the API call. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  payloadHash: string | null;

  @Column({ type: 'varchar', length: 16, default: DevRevSyncStatus.PENDING })
  status: DevRevSyncStatus;

  @Column({ type: 'integer', default: 0 })
  attempts: number;

  /** Error code and message only, never the payload. */
  @Column({ type: 'text', nullable: true })
  lastError: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  lastSyncedAt: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

/** userId for rows that belong to no learner (aspire_cohort lookups). */
export const NO_USER_ID = '00000000-0000-0000-0000-000000000000';
