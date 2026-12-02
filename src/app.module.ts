import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuthModule } from './auth/auth.module';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';
import { APP_GUARD } from '@nestjs/core';
import { CustomThrottlerGuard } from './common/guards/common-throttler.guard';
import { RedisModule } from './redis/redis.module';
import { RedisService } from './redis/redis.service';
import { RedisThrottlerStorage } from './redis/redis-throttler.storage';
import { FlappingModule } from './flapping/flapping.module';
import { QueueModule } from './queue/queue.module';
import { NotificationModule } from './notification/notification.module';
import { OutboxModule } from './outbox/outbox.module';
import { MonitorsModule } from './monitors/monitors.module';
import { IncidentsModule } from './incidents/incidents.module';
import { EscalationPoliciesModule } from './escalation-policies/escalation-policies.module';
import { NotificationChannelsModule } from './notification-channels/notification-channels.module';
import { RollupsModule } from './rollups/rollups.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { StatusPagesModule } from './status-pages/status-pages.module';
import { HealthModule } from './health/health.module';
import { RetentionModule } from './retention/retention.module';
import { validateEnv } from './common/config/validate-env';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnv,
    }),
    ThrottlerModule.forRootAsync({
      imports: [RedisModule],
      inject: [RedisService],
      useFactory: (redis: RedisService) => ({
        throttlers: [
          {
            ttl: 60 * 1000,
            limit: 200,
          },
        ],
        storage: new RedisThrottlerStorage(redis),
      }),
    }),
    ScheduleModule.forRoot(),
    RedisModule,
    FlappingModule,
    QueueModule,
    NotificationModule,
    OutboxModule,
    AuthModule,
    MonitorsModule,
    IncidentsModule,
    EscalationPoliciesModule,
    NotificationChannelsModule,
    RollupsModule,
    DashboardModule,
    StatusPagesModule,
    HealthModule,
    RetentionModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: APP_GUARD,
      useClass: CustomThrottlerGuard,
    },
  ],
})
export class AppModule {}
