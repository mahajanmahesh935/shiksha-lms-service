import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { IsBoolean, IsOptional, IsUUID } from 'class-validator';
import { Repository } from 'typeorm';
import { API_IDS } from '../common/constants/api-ids.constant';
import { ApiId } from '../common/decorators/api-id.decorator';
import { DevRevRecordService } from './devrev-record.service';
import { DevRevSyncQueue } from './devrev-sync.queue';
import { DevRevSync, DevRevSyncStatus } from './entities/devrev-sync.entity';
import { LearnerSourceLoader } from './learner-source.loader';

/** Exactly one of userId, cohortId (course.params.cohortId) or pathwayId (course.params.pathwayId). */
export class DevRevResyncDto {
  @IsOptional()
  @IsUUID()
  userId?: string;

  @IsOptional()
  @IsUUID()
  cohortId?: string;

  @IsOptional()
  @IsUUID()
  pathwayId?: string;
}

/** Exactly one of cohortId or pathwayId. */
export class DevRevBackfillDto {
  @IsOptional()
  @IsUUID()
  cohortId?: string;

  @IsOptional()
  @IsUUID()
  pathwayId?: string;

  /** Count the learners that would be queued, and queue nothing. */
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;
}

/**
 * Admin endpoints for the DevRev sync: resync or backfill learners, and see
 * sync state. Every endpoint except status answers 409 while sync is off.
 */
@ApiTags('DevRev Sync')
@ApiBearerAuth()
@Controller('devrev-sync')
export class DevRevSyncController {
  constructor(
    private readonly queue: DevRevSyncQueue,
    private readonly records: DevRevRecordService,
    private readonly loader: LearnerSourceLoader,
    @InjectRepository(DevRevSync)
    private readonly syncRepository: Repository<DevRevSync>,
  ) {}

  /**
   * Re-send one learner, or every learner of a cohort or pathway, in full,
   * ignoring the "unchanged" check. Use after fixing data or a DevRev schema
   * problem.
   */
  @Post('resync')
  @HttpCode(HttpStatus.OK)
  @ApiId(API_IDS.DEVREV_SYNC_RESYNC)
  @ApiOperation({
    summary: 'Re-send a learner, cohort or pathway to DevRev in full',
  })
  async resync(@Body() body: DevRevResyncDto) {
    this.requireRunning();
    const userIds = await this.learnersFor(body, true);
    await this.records.markForResync(userIds);
    const queued = await this.queue.enqueueLearners(userIds);
    return { queued };
  }

  /**
   * Queue every learner of a cohort or pathway. Unlike resync, payload hashes
   * are kept, so a repeated backfill only sends records that changed.
   * dryRun counts the learners without queueing. Run cohort by cohort, oldest
   * first, after the user service's backfill of the same cohort.
   */
  @Post('backfill')
  @HttpCode(HttpStatus.OK)
  @ApiId(API_IDS.DEVREV_SYNC_BACKFILL)
  @ApiOperation({
    summary: 'Queue every learner of a cohort or pathway for DevRev sync',
  })
  async backfill(@Body() body: DevRevBackfillDto) {
    this.requireRunning();
    const userIds = await this.learnersFor(body, false);
    const queued = body.dryRun ? 0 : await this.queue.enqueueLearners(userIds);
    return { learners: userIds.length, queued, dryRun: !!body.dryRun };
  }

  /** Counts by record type and status, queue counts, and the latest 50 FAILED or REJECTED records. */
  @Get('status')
  @ApiId(API_IDS.DEVREV_SYNC_STATUS)
  @ApiOperation({ summary: 'DevRev sync state' })
  async status(@Query('cohortId') cohortId?: string) {
    const counts = this.syncRepository
      .createQueryBuilder('s')
      .select('s.leafType', 'leafType')
      .addSelect('s.status', 'status')
      .addSelect('COUNT(*)::int', 'count')
      .groupBy('s.leafType')
      .addGroupBy('s.status');
    const failures = this.syncRepository
      .createQueryBuilder('s')
      .select([
        's.leafType',
        's.externalId',
        's.userId',
        's.cohortId',
        's.pathwayId',
        's.status',
        's.attempts',
        's.lastError',
        's.updatedAt',
      ])
      .where('s.status IN (:...failed)', {
        failed: [DevRevSyncStatus.FAILED, DevRevSyncStatus.REJECTED],
      })
      .orderBy('s.updatedAt', 'DESC')
      .limit(50);
    if (cohortId) {
      counts.where('s.cohortId = :cohortId', { cohortId });
      failures.andWhere('s.cohortId = :cohortId', { cohortId });
    }

    const [records, recentFailures, queue] = await Promise.all([
      counts.getRawMany(),
      failures.getMany(),
      this.queue.jobCounts(),
    ]);
    return { running: this.queue.isRunning, queue, records, recentFailures };
  }

  /**
   * Re-queue learners with a FAILED record (see
   * DevRevRecordService.userIdsToRetry). REJECTED records (schema errors and
   * other 4xx) are left for a resync after the fix. Meant for the external
   * scheduler, e.g. every 15 minutes.
   */
  @Post('cron/retry-failed')
  @HttpCode(HttpStatus.OK)
  @ApiId(API_IDS.DEVREV_SYNC_RETRY_FAILED)
  @ApiOperation({ summary: 'Re-queue learners with failed DevRev records' })
  async retryFailed() {
    this.requireRunning();
    const queued = await this.queue.enqueueLearners(
      await this.records.userIdsToRetry(),
    );
    return { queued };
  }

  private async learnersFor(
    body: { userId?: string; cohortId?: string; pathwayId?: string },
    allowUser: boolean,
  ): Promise<string[]> {
    const given = [
      allowUser && body.userId,
      body.cohortId,
      body.pathwayId,
    ].filter(Boolean);
    if (given.length !== 1) {
      throw new BadRequestException(
        allowUser
          ? 'Exactly one of userId, cohortId or pathwayId is required'
          : 'Exactly one of cohortId or pathwayId is required',
      );
    }
    if (allowUser && body.userId) return [body.userId];
    return body.cohortId
      ? this.loader.userIdsInCohort(body.cohortId)
      : this.loader.userIdsInPathway(body.pathwayId!);
  }

  private requireRunning(): void {
    if (!this.queue.isRunning) {
      throw new ConflictException(
        'DevRev sync is not running (DEVREV_SYNC_ENABLED is off or the DevRev token is empty)',
      );
    }
  }
}
