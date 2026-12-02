import { Module } from '@nestjs/common';
import { OutboxService } from './outbox.service';
import { NotificationModule } from '../notification/notification.module';
import { IncidentNotificationsModule } from '../incident-notifications/incident-notifications.module';
import { OutboxPoller } from './outbox-poller';
import { PrismaModule } from '../prisma.module';

@Module({
  imports: [PrismaModule, NotificationModule, IncidentNotificationsModule],
  providers: [OutboxService, OutboxPoller],
  exports: [OutboxService],
})
export class OutboxModule {}
