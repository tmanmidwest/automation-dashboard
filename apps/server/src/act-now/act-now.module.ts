import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { LoggingModule } from '../logging/logging.module';
import { OsUpdatesModule } from '../os-updates/os-updates.module';
import { TopologyModule } from '../topology/topology.module';
import { ActNowController } from './act-now.controller';
import { ActNowService } from './act-now.service';
import { ImageFixRunService } from './image-fix-run.service';
import { ConnectorsModule } from '../connectors/connectors.module';
import { StackBackupModule } from '../stack-backup/stack-backup.module';

/** Act Now: one worst-first worklist over updates, posture and backups. See docs/act-now.md. */
@Module({
  imports: [PrismaModule, LoggingModule, OsUpdatesModule, TopologyModule, ConnectorsModule, StackBackupModule],
  controllers: [ActNowController],
  providers: [ActNowService, ImageFixRunService],
  exports: [ActNowService],
})
export class ActNowModule {}
