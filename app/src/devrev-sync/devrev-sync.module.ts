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

/**
 * Syncs LMS courses and learners' course progress to DevRev, as course and
 * course_track records. The user service writes everything else.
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
    LearnerSyncService,
    DevRevSyncQueue,
  ],
  exports: [DevRevSyncQueue, LearnerSourceLoader],
})
export class DevRevSyncModule {}
