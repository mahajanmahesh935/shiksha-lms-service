import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DevRevClient } from './devrev.client';
import { DevRevRecordService } from './devrev-record.service';
import { DevRevSyncConfig } from './devrev-sync.config';
import { DevRevSyncController } from './devrev-sync.controller';
import { DevRevSyncQueue } from './devrev-sync.queue';
import { DevRevSync } from './entities/devrev-sync.entity';
import { LearnerSourceLoader } from './learner-source.loader';
import { LearnerSyncService } from './learner-sync.service';
import { PathwayKeyResolver } from './pathway-key.resolver';

/**
 * Syncs the LMS's part of the learner data to DevRev: progress, completion,
 * quiz and final-assessment fields on alp_enrollment, and progress on
 * elp_pathway. The user service writes the rest of those records.
 *
 * Global so the tracking and enrollment services (and the recalculation
 * worker) can inject DevRevSyncQueue without importing this module. Off
 * unless DEVREV_SYNC_ENABLED=true; see README.md in this folder.
 */
@Global()
@Module({
  imports: [ConfigModule, TypeOrmModule.forFeature([DevRevSync])],
  controllers: [DevRevSyncController],
  providers: [
    DevRevSyncConfig,
    DevRevClient,
    DevRevRecordService,
    LearnerSourceLoader,
    PathwayKeyResolver,
    LearnerSyncService,
    DevRevSyncQueue,
  ],
  exports: [DevRevSyncQueue, LearnerSourceLoader],
})
export class DevRevSyncModule {}
