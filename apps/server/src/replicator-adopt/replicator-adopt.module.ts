import { Module } from '@nestjs/common';
import { ConnectorsModule } from '../connectors/connectors.module';
import { AppReplicatorModule } from '../app-replicator/app-replicator.module';
import { StackBackupModule } from '../stack-backup/stack-backup.module';
import { ReplicatorAdoptService } from './replicator-adopt.service';
import { ReplicatorAdoptController } from './replicator-adopt.controller';

/**
 * Adopt a Portainer stack in place (docs/portainer-import.md, step 2). Its own
 * module because it needs both App Replicator and Stack Backup, and Stack Backup
 * already imports App Replicator.
 */
@Module({
  imports: [ConnectorsModule, AppReplicatorModule, StackBackupModule],
  controllers: [ReplicatorAdoptController],
  providers: [ReplicatorAdoptService],
  exports: [ReplicatorAdoptService],
})
export class ReplicatorAdoptModule {}
