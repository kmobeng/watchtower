import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { OutboxModule } from '../outbox/outbox.module';
import { PrismaModule } from '../prisma.module';
import { IncidentEventsModule } from './incident-events.module';
import { EscalationSweepService } from './escalation-sweep.service';
import { IncidentService } from './incident.service';
import { IncidentsController } from './incidents.controller';

@Module({
  imports: [PrismaModule, AuthModule, OutboxModule, IncidentEventsModule],
  controllers: [IncidentsController],
  providers: [IncidentService, EscalationSweepService],
  exports: [IncidentService],
})
export class IncidentsModule {}
