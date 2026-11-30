import { Module } from '@nestjs/common';
import { ConnectorsModule } from '../connectors/connectors.module';
import { ReplicatorService } from './replicator.service';
import { DeploymentService } from './deployment.service';
import { RepoIntrospectService } from './repo-introspect.service';
import { PortAllocatorService } from './port-allocator.service';
import { IngressService } from './ingress.service';
import { IngressOps } from './ingress-ops.service';
import { UpdateCheckService } from './update-check.service';
import { DeletionHoldService } from './deletion-hold.service';
import { DockerDeployTarget } from './docker-deploy-target';
import { EcsDeployTarget } from './ecs-deploy-target';
import { EcsBuilderService } from './ecs-builder.service';
import { AppReplicatorController } from './app-replicator.controller';
import { RemovedDeploymentsService } from './removed-deployments.service';
import { PortainerImportService } from './portainer-import.service';

/**
 * App Replicator — register a Git-repo app once, deploy it as many isolated
 * instances onto a Docker host. Orchestrates the Docker connector's stack deploy
 * (ConnectorsModule) plus the vault + audit (global). See docs/app-replicator.md.
 */
@Module({
  imports: [ConnectorsModule],
  controllers: [AppReplicatorController],
  providers: [ReplicatorService, DeploymentService, RepoIntrospectService, PortAllocatorService, IngressService, IngressOps, UpdateCheckService, DeletionHoldService, DockerDeployTarget, EcsDeployTarget, EcsBuilderService, RemovedDeploymentsService, PortainerImportService],
  // Exported so the shared tool catalog (assistant / MCP) can read apps, deployments, update
  // status, and drive deploy / redeploy / teardown / ingress (Computer-only write tools).
  // PortAllocatorService is also used by stack restore's port preflight — one
  // definition of "which host ports are taken", not two.
  exports: [PortainerImportService, ReplicatorService, DeploymentService, RemovedDeploymentsService, UpdateCheckService, IngressService, IngressOps, PortAllocatorService],
})
export class AppReplicatorModule {}
