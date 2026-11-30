import { Injectable } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { LoggingService } from '../logging/logging.service';
import { DeploymentService } from './deployment.service';

/**
 * Runs the delayed-deletion hold: every few seconds, tears down deployments
 * whose `deleteAt` has passed (see deletion-hold.ts). Because the hold is a DB
 * timestamp, a restart during the hold just means the first sweep after boot
 * picks it up; a teardown cut off mid-way by a restart is resumed too.
 */
@Injectable()
export class DeletionHoldService {
  private running = false;

  constructor(
    private readonly deployments: DeploymentService,
    private readonly logging: LoggingService,
  ) {}

  @Interval('replicator-delete-hold', 5000)
  async sweep(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.deployments.runDueDeletions();
    } catch (err) {
      void this.logging.warn('replicator', `Deletion-hold sweep failed: ${err instanceof Error ? err.message : err}`);
    } finally {
      this.running = false;
    }
  }
}
