import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma.module';
import { RedisModule } from '../redis/redis.module';
import { RetentionService } from './retention.service';

/**
 * Nightly cleanup of raw checks and processed outbox events. API process
 * only, like rollups: the worker never registers this cron.
 */
@Module({
  imports: [PrismaModule, RedisModule],
  providers: [RetentionService],
})
export class RetentionModule {}
