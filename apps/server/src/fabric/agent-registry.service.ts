import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { WebSocket } from 'ws';
import { randomUUID } from 'crypto';
import {
  FABRIC_AGENT_VERSION,
  type FabricAgentStatus,
  type FabricControlFrame,
  type FabricDesktopStartedFrame,
  type FabricProxyRescueOutcome,
  type FabricHelloFrame,
  type FabricHealthFrame,
  type FabricUpdatesFrame,
  type FabricUpdatesLogFrame,
  type FabricUpdatesResultFrame,
  type OsUpdateReboot,
  type OsUpdateScope,
} from '@cerebro/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../logging/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { fabricHostAlias } from '@cerebro/shared';
import { parseCredential, safeEqualHex, sha256 } from './fabric-credentials';
import { combineTransport, type DetectedTransport } from './agent-transport';
import { friendlyCaTrustError } from './ca-trust-error';
import { StreamMux, type TunnelStream } from './stream-mux';
import { fabricConfig } from './fabric-config';
import { FabricCaService } from './fabric-ca.service';
import { FabricUpdateSigningService } from './fabric-update-signing.service';

interface LiveAgent {
  ws: WebSocket;
  /** How this connection reached Cerebro (agent-transport.ts); null for connections registered without it. */
  transport: DetectedTransport | null;
  lastBeat: number;
  offlineTimer: NodeJS.Timeout;
  mux: StreamMux;
}

/**
 * Tracks the live, connected Fabric agents (in memory) and reconciles their
 * liveness into the Agent table. One process is the rendezvous point for all
 * agents; a missed-heartbeat window flips an agent offline. Phase 1 carries no
 * data streams — this only handles identity + liveness.
 */
@Injectable()
export class AgentRegistryService {
  private readonly logger = new Logger(AgentRegistryService.name);
  private readonly live = new Map<string, LiveAgent>();
  /** Last failed SSH CA trust install per agent (plain words); cleared on success. */
  private readonly caTrustErrors = new Map<string, string>();
  /**
   * Agents whose control connection just dropped and are within the offline grace
   * window — held here so a fast reconnect (the common case: a proxy recycled the
   * WebSocket) is swallowed without a status flicker or a false "offline" alert.
   */
  private readonly pendingOffline = new Map<string, NodeJS.Timeout>();
  /** In-flight desktop-start requests, keyed by request id, awaiting the agent's reply. */
  private readonly pendingDesktop = new Map<string, { resolve: (f: FabricDesktopStartedFrame) => void; timer: NodeJS.Timeout }>();
  /** In-flight proxy-rescue commands, keyed by run id, awaiting the agent's result. */
  private readonly pendingRescue = new Map<string, { resolve: (r: FabricProxyRescueOutcome) => void; timer: NodeJS.Timeout }>();
  /**
   * Health hooks, installed by HealthService (docs/health-monitoring.md). Kept as
   * hooks rather than a DI dependency so Fabric doesn't depend on the Health module.
   */
  private health: {
    ingest: (agentId: string, frame: FabricHealthFrame) => Promise<void>;
    /** Health cadence for this agent (0 = off, e.g. a Waypoint deferring to an agent on the same box). */
    intervalMs: (agentId: string) => number;
    /** True when this agent's offline should NOT alert (a workstation). */
    quietOffline: (agentId: string) => Promise<boolean>;
  } | null = null;
  private updates: {
    report: (agentId: string, frame: FabricUpdatesFrame) => Promise<void>;
    log: (agentId: string, frame: FabricUpdatesLogFrame) => Promise<void>;
    result: (agentId: string, frame: FabricUpdatesResultFrame) => Promise<void>;
    /**
     * True while Cerebro expects this agent to drop for an OS-update restart: the
     * drop then shows at once (no reconnect grace) and sends no offline / back-online
     * alert. The OS Updates module alerts if it doesn't come back.
     */
    expectsRestart: (agentId: string) => boolean;
    /** The agent's control connection came up (after hello, with its boot time when it sends one) or went down. */
    connection: (agentId: string, up: boolean, bootTimeSec?: number) => void;
  } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly ca: FabricCaService,
    private readonly updateSigning: FabricUpdateSigningService,
  ) {}

  /**
   * Reconcile the DB against the live registry once a minute. Catches agents that
   * are marked 'online' in the DB but hold no live connection and haven't been
   * seen for a while — e.g. an agent that died while this process was restarting,
   * so no in-memory offline transition ever fired. Marks them offline (which also
   * raises the offline alert), reusing the normal path. The lastSeen grace avoids
   * false positives while an agent is mid-reconnect right after a restart.
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async reconcileOffline(): Promise<void> {
    const staleBefore = new Date(Date.now() - fabricConfig.reconcileGraceMs);
    let rows: { id: string; lastSeenAt: Date | null }[];
    try {
      rows = await this.prisma.agent.findMany({
        where: { status: 'online' },
        select: { id: true, lastSeenAt: true },
      });
    } catch {
      return;
    }
    for (const a of rows) {
      if (this.isOnline(a.id) || this.pendingOffline.has(a.id)) continue; // live or within grace
      if (a.lastSeenAt && a.lastSeenAt > staleBefore) continue; // may be reconnecting; wait
      await this.finalizeOffline(a.id, 'no heartbeat (reconciled)');
    }
  }

  /** Install the Health module's hooks (called once by HealthService on init). */
  setHealthHooks(hooks: NonNullable<AgentRegistryService['health']>): void {
    this.health = hooks;
  }

  /** Push the health reporting cadence to every connected agent (each gets its own, via the hook). */
  broadcastHealthInterval(intervalMs: number): void {
    for (const id of this.live.keys()) {
      this.send(id, { t: 'health-config', healthIntervalMs: this.health ? this.health.intervalMs(id) : intervalMs });
    }
  }

  /** Push one agent's health cadence (no-op when it isn't connected). */
  sendHealthInterval(agentId: string, intervalMs: number): void {
    if (this.live.has(agentId)) this.send(agentId, { t: 'health-config', healthIntervalMs: intervalMs });
  }

  /** Install the OS Updates module's hooks (called once by OsUpdatesService on init). */
  setUpdatesHooks(hooks: NonNullable<AgentRegistryService['updates']>): void {
    this.updates = hooks;
  }

  /** Ask an agent to look for OS updates now. Returns whether it was online. */
  requestUpdatesCheck(agentId: string): boolean {
    if (!this.live.has(agentId)) return false;
    this.send(agentId, { t: 'updates-check' });
    return true;
  }

  /**
   * Send a signed install / restart command. Throws when the agent is offline. The
   * signature is added in vault signing mode; an agent with a pinned key refuses
   * an unsigned one and reports that back as a refused run.
   */
  async sendUpdatesCommand(
    agentId: string,
    cmd: { runId: string; action: 'install'; scope: OsUpdateScope; reboot: OsUpdateReboot } | { runId: string; action: 'reboot' | 'repair' },
  ): Promise<{ signed: boolean }> {
    if (!this.live.has(agentId)) throw new Error('The machine is offline.');
    const agent = await this.prisma.agent.findUnique({ where: { id: agentId }, select: { credHash: true } });
    if (!agent?.credHash) throw new Error('This agent has no credential (revoked?).');
    if (cmd.action === 'install') {
      const token = await this.updateSigning.signUpdatesToken(agent.credHash, cmd.runId, 'install', cmd.scope, cmd.reboot).catch(() => null);
      this.send(agentId, { t: 'updates-install', runId: cmd.runId, scope: cmd.scope, reboot: cmd.reboot, ...(token ? { issuedAt: token.issuedAt, sig: token.signature } : {}) });
      return { signed: !!token };
    }
    const token = await this.updateSigning.signUpdatesToken(agent.credHash, cmd.runId, cmd.action).catch(() => null);
    this.send(agentId, { t: cmd.action === 'repair' ? 'updates-repair' : 'updates-reboot', runId: cmd.runId, ...(token ? { issuedAt: token.issuedAt, sig: token.signature } : {}) });
    return { signed: !!token };
  }

  /**
   * Ask the agent to bring back a Docker host's socket proxy from its own machine
   * (docs/cerebro-plumbing.md, proxy rescue). Signed in vault mode like the update
   * commands; an agent with a pinned key refuses an unsigned one. Resolves with the
   * agent's outcome; rejects when the agent is offline or doesn't answer in time.
   */
  async sendProxyRescue(agentId: string, cmd: { runId: string; container: string; port: number }, timeoutMs = 90_000): Promise<FabricProxyRescueOutcome & { signed: boolean }> {
    if (!this.live.has(agentId)) throw new Error('The agent is offline.');
    const agent = await this.prisma.agent.findUnique({ where: { id: agentId }, select: { credHash: true } });
    if (!agent?.credHash) throw new Error('This agent has no credential (revoked?).');
    const token = await this.updateSigning.signProxyRescueToken(agent.credHash, cmd.runId, cmd.container, cmd.port).catch(() => null);
    const result = await new Promise<FabricProxyRescueOutcome>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRescue.delete(cmd.runId);
        reject(new Error('The agent did not answer the rescue command in time. It may be running an agent older than 0.11.0.'));
      }, timeoutMs);
      this.pendingRescue.set(cmd.runId, { resolve, timer });
      this.send(agentId, { t: 'proxy-rescue', runId: cmd.runId, container: cmd.container, port: cmd.port, ...(token ? { issuedAt: token.issuedAt, sig: token.signature } : {}) });
    });
    return { ...result, signed: !!token };
  }

  /** Ask one connected agent for a fresh health sample. Returns whether it was online. */
  requestHealthNow(agentId: string): boolean {
    if (!this.live.has(agentId)) return false;
    this.send(agentId, { t: 'health-now' });
    return true;
  }

  /** Ask one connected agent to re-read drives / ZFS / ECC now (agent 0.15+). */
  requestHardwareCheck(agentId: string): boolean {
    if (!this.live.has(agentId)) return false;
    this.send(agentId, { t: 'hardware-check' });
    return true;
  }

  /** Verify a presented agent credential; returns the agent id or null. */
  async authenticate(credential: string): Promise<string | null> {
    const outcome = await this.authenticateOutcome(credential);
    return outcome.status === 'ok' ? outcome.agentId : null;
  }

  /**
   * Richer auth outcome for the relay so it can pick the right HTTP status:
   *  - `ok`   → authenticated (includes a `deleting` tombstone, so `onHello` can
   *             push its uninstall — that box is authorized to reconnect briefly).
   *  - `gone` → the credential's prefix matches an agent that was **revoked**
   *             (positively removed). The relay answers 410 so the box self-uninstalls
   *             instead of looping as a zombie. Prefix is unguessably random, so a
   *             match is strong evidence it really is that (now-removed) agent.
   *  - `bad`  → malformed, unknown prefix, or wrong secret → 401 (never self-destruct;
   *             an unknown prefix could just be a healthy agent pointed at the wrong URL).
   */
  async authenticateOutcome(
    credential: string,
  ): Promise<{ status: 'ok'; agentId: string } | { status: 'gone' } | { status: 'bad' }> {
    const parsed = parseCredential(credential);
    if (!parsed) return { status: 'bad' };
    const agent = await this.prisma.agent.findUnique({ where: { credPrefix: parsed.prefix } });
    if (!agent) return { status: 'bad' };
    // Revoke clears credHash, so we can't verify the secret — a prefix match to a
    // revoked row is itself the positive "this agent was removed" signal.
    if (agent.status === 'revoked') return { status: 'gone' };
    if (!agent.credHash) return { status: 'bad' };
    if (!safeEqualHex(sha256(parsed.secret), agent.credHash)) return { status: 'bad' };
    return { status: 'ok', agentId: agent.id };
  }

  /** True while the agent holds a live control connection. */
  isOnline(agentId: string): boolean {
    return this.live.has(agentId);
  }

  /**
   * The effective status to show: the live connection wins for connected agents;
   * otherwise the stored status carries pending/revoked, and everything else that
   * has ever connected reads as offline.
   */
  statusOf(agentId: string, stored: string): FabricAgentStatus {
    // A live connection — or one within the brief reconnect grace — reads online,
    // so a proxy recycling the WebSocket doesn't flicker the card to offline.
    // A pending-removal tombstone always reads "deleting", even while a live socket
    // is briefly up (we're uninstalling it, not bringing it online).
    if (stored === 'deleting') return 'deleting';
    if (this.isOnline(agentId) || this.pendingOffline.has(agentId)) return 'online';
    if (stored === 'pending' || stored === 'revoked') return stored;
    return 'offline';
  }

  /**
   * Attach a freshly-authenticated agent socket. Waits for the `hello` frame to
   * mark it online (so a socket that connects but never identifies never flips
   * the agent green). Wires close/error to teardown.
   */
  register(agentId: string, ws: WebSocket, transport: DetectedTransport | null = null): void {
    // Reconnected within the offline grace window — swallow the blip: cancel the
    // pending-offline timer so no status change or "offline" alert ever fires.
    const pending = this.pendingOffline.get(agentId);
    if (pending) {
      clearTimeout(pending);
      this.pendingOffline.delete(agentId);
      this.logger.log(`Agent ${agentId} reconnected within grace — offline suppressed.`);
    }
    // Replace any stale connection for the same agent — dispose it FULLY (offline
    // timer + mux), not just close the socket. Once we overwrite this.live below, the
    // old socket's handleClose no-ops (entry.ws !== ws), so a concurrent duplicate
    // connection would otherwise leak the old mux's streams and its offline timer.
    const stale = this.live.get(agentId);
    if (stale) {
      clearTimeout(stale.offlineTimer);
      stale.mux.dispose();
      try {
        stale.ws.close(4000, 'superseded');
      } catch {
        /* noop */
      }
    }

    const entry: LiveAgent = {
      ws,
      transport,
      lastBeat: Date.now(),
      offlineTimer: this.armOfflineTimer(agentId),
      mux: new StreamMux(
        (frame) => {
          try {
            ws.send(JSON.stringify(frame));
          } catch {
            /* socket gone */
          }
        },
        (buf) => {
          try {
            ws.send(buf, { binary: true });
          } catch {
            /* socket gone */
          }
        },
        this.logger,
      ),
    };
    this.live.set(agentId, entry);

    ws.on('close', () => this.handleClose(agentId, ws));
    ws.on('error', () => this.handleClose(agentId, ws));
    this.logger.log(`Agent ${agentId} connected.`);
  }

  /**
   * Open a tunnelled TCP stream to a target on the agent. Resolves once the
   * agent reports the local dial succeeded. Throws if the agent is offline or
   * the dial fails/times out.
   */
  openStream(agentId: string, host: string, port: number): Promise<TunnelStream> {
    const entry = this.live.get(agentId);
    if (!entry) return Promise.reject(new Error('Agent is not connected.'));
    return entry.mux.openStream(host, port);
  }

  /** Route an inbound BINARY tunnel-data frame (streamId prefix + payload). */
  handleAgentData(agentId: string, data: Buffer): void {
    const entry = this.live.get(agentId);
    if (!entry || data.length < 4) return;
    const streamId = data.readUInt32BE(0);
    entry.mux.handleData(streamId, data.subarray(4));
  }

  /** Route one decoded control frame from an agent. */
  async handleFrame(agentId: string, frame: FabricControlFrame): Promise<void> {
    switch (frame.t) {
      case 'hello':
        await this.onHello(agentId, frame);
        break;
      case 'heartbeat':
        this.onHeartbeat(agentId);
        break;
      case 'targets':
        // The agent re-probed its ports and the reachable set changed — reconcile
        // the same way as hello, so a newly-enabled service appears live.
        await this.syncTargets(agentId, frame.targets ?? []);
        break;
      case 'ca-result':
        if (frame.ok) {
          this.caTrustErrors.delete(agentId);
          await this.prisma.agent
            .update({ where: { id: agentId }, data: { caTrustedAt: new Date() } })
            .catch(() => undefined);
        } else {
          const os = await this.prisma.agent
            .findUnique({ where: { id: agentId }, select: { os: true } })
            .then((a) => a?.os ?? null)
            .catch(() => null);
          this.caTrustErrors.set(agentId, friendlyCaTrustError(frame.error, os));
        }
        await this.audit.record({
          action: frame.ok ? 'fabric.ca.host_trusted' : 'fabric.ca.host_trust_failed',
          target: agentId,
          meta: frame.ok ? {} : { error: frame.error },
        });
        break;
      case 'host-key':
        await this.signHostCertFor(agentId, frame.publicKey, frame.keyType);
        break;
      case 'uninstall-ack':
        await this.purgeUninstalledAgent(agentId);
        break;
      case 'desktop-started': {
        const p = this.pendingDesktop.get(frame.id);
        if (p) { clearTimeout(p.timer); this.pendingDesktop.delete(frame.id); p.resolve(frame); }
        break;
      }
      case 'desktop-stopped':
        break; // fire-and-forget teardown ack
      case 'proxy-rescue-result': {
        const p = this.pendingRescue.get(frame.runId);
        if (p) { clearTimeout(p.timer); this.pendingRescue.delete(frame.runId); p.resolve(frame.result); }
        break;
      }
      case 'health':
        if (this.health) {
          await this.health.ingest(agentId, frame).catch((e) =>
            this.logger.warn(`Health ingest failed for ${agentId}: ${e instanceof Error ? e.message : e}`),
          );
        }
        break;
      case 'updates':
      case 'updates-log':
      case 'updates-result':
        if (this.updates) {
          const fn = frame.t === 'updates' ? this.updates.report(agentId, frame) : frame.t === 'updates-log' ? this.updates.log(agentId, frame) : this.updates.result(agentId, frame);
          await fn.catch((e) => this.logger.warn(`OS updates frame (${frame.t}) failed for ${agentId}: ${e instanceof Error ? e.message : e}`));
        }
        break;
      case 'stream-opened':
      case 'stream-error':
      case 'close-stream':
        this.live.get(agentId)?.mux.handleControl(frame);
        break;
      default:
        // Broker-only frame types are ignored if an agent ever sends them.
        break;
    }
  }

  /** Agent columns recording how this connection reached Cerebro (docs/fabric-remote-access.md#encrypted-connection). */
  private transportFields(t: DetectedTransport | null, urlScheme: string | undefined) {
    const scheme = urlScheme === 'https' || urlScheme === 'http' ? urlScheme : null;
    const c = combineTransport(t, scheme);
    if (c.secure == null) return {};
    return { transportSecure: c.secure, transportVia: c.via, transportPeer: t?.peer || null, urlScheme: scheme, transportAt: new Date() };
  }

  /** Audit + log when an agent's connection turns unencrypted (or back). */
  private async noteTransportChange(
    agentId: string,
    before: { name: string; transportSecure?: boolean | null },
    t: DetectedTransport | null,
    urlScheme: string | undefined,
  ): Promise<void> {
    const c = combineTransport(t, urlScheme === 'https' || urlScheme === 'http' ? urlScheme : null);
    if (c.secure == null || c.secure === before.transportSecure) return;
    if (!c.secure) this.logger.warn(`Agent ${before.name} (${agentId}) is connected WITHOUT encryption: ${c.via}${t?.peer ? ` from ${t.peer}` : ''}.`);
    await this.audit.record({
      action: c.secure ? 'fabric.agent.transport_encrypted' : 'fabric.agent.transport_plaintext',
      target: agentId,
      meta: { name: before.name, via: c.via, peer: t?.peer ?? null, urlScheme: urlScheme ?? null },
    });
  }

  private async onHello(agentId: string, frame: FabricHelloFrame): Promise<void> {
    const entry = this.live.get(agentId);
    if (!entry) return;
    entry.lastBeat = Date.now();

    const before = await this.prisma.agent.findUnique({ where: { id: agentId } });
    if (!before || before.status === 'revoked') {
      entry.ws.close(4003, 'revoked');
      return;
    }

    // Tombstoned: the operator asked to remove this box while it was offline. Don't
    // bring it online — re-push the uninstall and wait for the ack (which purges the
    // row). Every check-in re-pushes until it sticks.
    if (before.status === 'deleting') {
      await this.requestUninstall(agentId);
      await this.audit.record({
        action: 'fabric.agent.uninstall_pushed',
        target: agentId,
        meta: { name: before.name, hostname: frame.hostname, agentVersion: frame.agentVersion },
      });
      return;
    }

    await this.prisma.agent.update({
      where: { id: agentId },
      data: {
        status: 'online',
        os: frame.os ?? before.os,
        osVersion: frame.osVersion ?? before.osVersion,
        hostname: frame.hostname ?? before.hostname,
        agentVersion: frame.agentVersion ?? before.agentVersion,
        localIp: frame.localIp ?? before.localIp,
        lastSeenAt: new Date(),
        ...this.transportFields(entry.transport, frame.urlScheme),
      },
    });
    await this.noteTransportChange(agentId, before, entry.transport, frame.urlScheme);

    // A Waypoint self-discovers nothing — its targets are operator-curated, so we
    // never let its self-report touch the allow-list. An endpoint agent reconciles
    // its discovered loopback services as before.
    if (before.mode !== 'waypoint') {
      await this.syncTargets(agentId, frame.targets ?? []);
    }

    if (before.status !== 'online') {
      await this.audit.record({
        action: 'fabric.agent.online',
        target: agentId,
        meta: { name: before.name, hostname: frame.hostname, os: frame.os, agentVersion: frame.agentVersion },
      });
      // Recovery alert only when it was actually offline (not first enrollment), and
      // never for a workstation (its offline wasn't alerted either).
      const quiet = (this.updates?.expectsRestart(agentId) ?? false) || (this.health ? await this.health.quietOffline(agentId).catch(() => false) : false);
      if (before.status === 'offline' && !quiet) {
        await this.notifications
          .dispatchAlert('fabric.agent_online', {
            title: `Fabric agent back online: ${before.name}`,
            body: `${before.name}${frame.hostname ? ` (${frame.hostname})` : ''} reconnected to Cerebro.`,
            dedupeKey: `fabric-online:${agentId}`,
          })
          .catch(() => undefined);
      }
    }

    // A Waypoint learns its reachable set from the broker: send the curated
    // allow-list with the ack so it can serve sessions immediately on connect.
    const allow = before.mode === 'waypoint' ? await this.computeAllow(agentId) : undefined;
    // The agent pins this on first receipt and verifies every self-update against
    // it; null when update signing isn't set up (agent then keeps its legacy path).
    const updateSigningPublicKey = (await this.updateSigning.publicKeyForAck().catch(() => null)) ?? undefined;
    this.send(agentId, {
      t: 'hello-ack',
      agentId,
      heartbeatMs: fabricConfig.heartbeatMs,
      latestAgentVersion: FABRIC_AGENT_VERSION,
      ...(this.health ? { healthIntervalMs: this.health.intervalMs(agentId) } : {}),
      ...(updateSigningPublicKey ? { updateSigningPublicKey } : {}),
      ...(allow ? { allow, egressCidrs: before.egressCidrs ?? [] } : {}),
    });

    // Auto-trust: push CA trust to an untrusted agent (once it succeeds, the
    // caTrustedAt flag stops this from firing again).
    if (!before.caTrustedAt) void this.maybeAutoTrustCa(agentId);
    // OS Updates follows machines back from an update restart.
    this.updates?.connection(agentId, true, typeof frame.bootTime === 'number' && frame.bootTime > 0 ? frame.bootTime : undefined);
  }

  /** The set of LAN host:port a Waypoint is permitted to dial (its routes). */
  private async computeAllow(agentId: string): Promise<Array<{ host: string; port: number }>> {
    const rows = await this.prisma.agentTarget.findMany({
      where: { agentId },
      select: { host: true, port: true },
    });
    // De-dupe (a host may host several protocols on distinct ports).
    const seen = new Set<string>();
    const out: Array<{ host: string; port: number }> = [];
    for (const r of rows) {
      const key = `${r.host}:${r.port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ host: r.host, port: r.port });
    }
    return out;
  }

  /**
   * Push a Waypoint's current allow-list to it live (after an operator adds/edits/
   * removes a route), so its reachable set updates without a reconnect.
   * Best-effort: only reaches an online agent. Returns whether it was delivered.
   */
  async pushAllow(agentId: string): Promise<boolean> {
    if (!this.live.has(agentId)) return false;
    const agent = await this.prisma.agent.findUnique({
      where: { id: agentId },
      select: { egressCidrs: true },
    });
    const allow = await this.computeAllow(agentId);
    this.send(agentId, { t: 'set-allow', allow, egressCidrs: agent?.egressCidrs ?? [] });
    return true;
  }

  /** If auto-trust is on and the CA is enabled, push CA trust to this agent. */
  private async maybeAutoTrustCa(agentId: string): Promise<void> {
    try {
      if (!(await this.ca.autoTrustEnabled())) return;
      const pub = await this.ca.publicKey();
      if (!pub) return;
      if (this.requestInstallCa(agentId, pub)) {
        await this.audit.record({ action: 'fabric.ca.autotrust_pushed', target: agentId });
      }
    } catch {
      /* best-effort */
    }
  }

  private onHeartbeat(agentId: string): void {
    const entry = this.live.get(agentId);
    if (!entry) return;
    entry.lastBeat = Date.now();
    clearTimeout(entry.offlineTimer);
    entry.offlineTimer = this.armOfflineTimer(agentId);
    // Best-effort liveness stamp; fire-and-forget at homelab cardinality.
    this.prisma.agent
      .update({ where: { id: agentId }, data: { lastSeenAt: new Date() } })
      .catch(() => undefined);
  }

  /** Reconcile the agent's declared local targets into AgentTarget rows. */
  private async syncTargets(
    agentId: string,
    targets: FabricHelloFrame['targets'],
  ): Promise<void> {
    // Never let a Waypoint's (unexpected) self-report inject allow-list rows — its
    // targets are operator-curated only.
    const agent = await this.prisma.agent.findUnique({
      where: { id: agentId },
      select: { mode: true, os: true },
    });
    if (agent?.mode === 'waypoint') return;
    // On a Linux box the one-click Remote Desktop owns the GUI: it enables gnome-remote-desktop
    // on loopback 3389 itself. The port-probe would then auto-advertise a raw `RDP :3389` route,
    // but that route's generic Connect defaults to a security mode grd rejects (grd needs NLA) —
    // so it's a dead-looking duplicate of the Remote Desktop button. Suppress it on Linux
    // endpoints (users reach the Linux desktop via Remote Desktop). See docs/fabric-remote-desktop.md.
    const suppressLinuxRdp = agent?.os === 'linux';
    for (const t of targets) {
      if (t.kind !== 'ssh' && t.kind !== 'rdp' && t.kind !== 'vnc') continue;
      // An endpoint agent only ever proxies its own loopback services (its allow-list
      // is loopback-only), so pin the stored host to 127.0.0.1 — don't let a
      // compromised/rogue agent self-report a misleading non-loopback target row.
      const host = '127.0.0.1';
      const port = Number(t.port);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
      if (suppressLinuxRdp && t.kind === 'rdp' && port === 3389) continue;
      await this.prisma.agentTarget
        .upsert({
          where: { agentId_kind_host_port: { agentId, kind: t.kind, host, port } },
          update: { label: t.label ?? undefined },
          create: { agentId, kind: t.kind, host, port, label: t.label ?? null },
        })
        .catch(() => undefined);
    }
    // Reap any phantom `RDP :3389` row created on a Linux endpoint before this rule existed
    // (syncTargets only upserts, so stale discovered rows never prune themselves).
    if (suppressLinuxRdp) {
      await this.prisma.agentTarget
        .deleteMany({ where: { agentId, kind: 'rdp', host: '127.0.0.1', port: 3389 } })
        .catch(() => undefined);
    }
  }

  /**
   * Ask a currently-connected agent to uninstall itself (stop its service and
   * remove its files), then drop the connection shortly after so the frame
   * flushes. Best-effort: only reaches an online agent. Returns whether the
   * agent was online to receive it.
   */
  /**
   * Ask an online agent to set up a one-click remote desktop with the given one-time
   * credential, and wait for its reply (port + protocol, or a failure message). The agent
   * does the OS-specific enabling (e.g. gnome-remote-desktop); the broker then brokers an
   * RDP/VNC session to the returned loopback port. Rejects if the agent is offline or slow.
   */
  startDesktop(
    agentId: string,
    req: { username: string; password: string; proto?: 'rdp' | 'vnc'; width?: number; height?: number },
  ): Promise<FabricDesktopStartedFrame> {
    if (!this.isOnline(agentId)) return Promise.reject(new Error('The agent is offline.'));
    const id = randomUUID();
    return new Promise<FabricDesktopStartedFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingDesktop.delete(id);
        reject(new Error('The agent did not respond to the remote-desktop request in time.'));
      }, 60_000);
      this.pendingDesktop.set(id, { resolve, timer });
      this.send(agentId, {
        t: 'desktop-start',
        id,
        username: req.username,
        password: req.password,
        proto: req.proto,
        width: req.width,
        height: req.height,
      });
    });
  }

  /** Tell the agent to tear down the remote desktop started under `id`. Fire-and-forget. */
  stopDesktop(agentId: string, id: string): void {
    this.send(agentId, { t: 'desktop-stop', id });
  }

  async requestUninstall(agentId: string): Promise<boolean> {
    const entry = this.live.get(agentId);
    if (!entry) return false;
    // Sign an uninstall authorization bound to this agent's credential hash so a
    // broker that can talk TLS but lacks the vault key can't forge it. Null when
    // signing is off/offline — a pinned agent then fails closed (manual uninstall).
    const agent = await this.prisma.agent.findUnique({ where: { id: agentId }, select: { credHash: true } }).catch(() => null);
    const token = agent?.credHash ? await this.updateSigning.signUninstallToken(agent.credHash).catch(() => null) : null;
    try {
      entry.ws.send(JSON.stringify({
        t: 'uninstall',
        ...(token ? { uninstallSig: token.signature, uninstallIssuedAt: token.issuedAt } : {}),
      }));
    } catch {
      /* socket gone */
    }
    setTimeout(() => this.disconnect(agentId, 4003, 'uninstalled'), 3000);
    return true;
  }

  /**
   * An agent confirmed it received the uninstall and is removing itself — purge the
   * tombstoned row now. Only a `deleting` row is purged, so a stray/replayed ack can
   * never delete a live agent. This is the positive confirmation that closes the
   * delete lifecycle (see docs/fabric-waypoints.md).
   */
  private async purgeUninstalledAgent(agentId: string): Promise<void> {
    const agent = await this.prisma.agent.findUnique({ where: { id: agentId } }).catch(() => null);
    if (!agent || agent.status !== 'deleting') return;
    await this.prisma.agent.delete({ where: { id: agentId } }).catch(() => undefined);
    await this.audit.record({
      action: 'fabric.agent.uninstalled',
      target: agentId,
      meta: { name: agent.name, mode: agent.mode },
    });
    this.logger.log(`Agent ${agentId} (${agent.name}) confirmed uninstall — row purged.`);
    this.disconnect(agentId, 4003, 'uninstalled');
  }

  /** Push an SSH CA public key to an online agent to install into sshd trust.
   *  Returns whether the agent was online to receive it. */
  /** Plain-words reason the last CA trust install on this agent failed, or null. */
  caTrustError(agentId: string): string | null {
    return this.caTrustErrors.get(agentId) ?? null;
  }

  requestInstallCa(agentId: string, caPublicKey: string): boolean {
    const entry = this.live.get(agentId);
    if (!entry) return false;
    this.send(agentId, { t: 'install-ca', caPublicKey });
    return true;
  }

  /** Sign an agent's offered host key into a host cert and send it back. The
   *  principal is `cerebro.<slug(name)>` — the same alias the CLI verifies against. */
  private async signHostCertFor(agentId: string, publicKey: string, keyType: string): Promise<void> {
    const agent = await this.prisma.agent.findUnique({ where: { id: agentId }, select: { name: true } });
    if (!agent) return;
    try {
      const { certificate } = await this.ca.signHostCert(publicKey, fabricHostAlias(agent.name), agent.name);
      this.send(agentId, { t: 'host-cert', certificate, keyType });
    } catch (e) {
      await this.audit.record({
        action: 'fabric.ca.host_cert_failed',
        target: agentId,
        meta: { error: e instanceof Error ? e.message : String(e) },
      });
    }
  }

  /** Force-disconnect an agent (used on revoke/delete). */
  disconnect(agentId: string, code = 4003, reason = 'revoked'): void {
    const entry = this.live.get(agentId);
    if (!entry) return;
    clearTimeout(entry.offlineTimer);
    this.live.delete(agentId);
    entry.mux.dispose();
    try {
      entry.ws.close(code, reason);
    } catch {
      /* already closing */
    }
  }

  private send(agentId: string, frame: FabricControlFrame): void {
    const entry = this.live.get(agentId);
    if (!entry) return;
    try {
      entry.ws.send(JSON.stringify(frame));
    } catch {
      /* socket gone; close handler will clean up */
    }
  }

  private armOfflineTimer(agentId: string): NodeJS.Timeout {
    const timer = setTimeout(
      () => this.beginOffline(agentId, 'missed heartbeats'),
      fabricConfig.heartbeatMs * (fabricConfig.missedBeatsOffline + 1),
    );
    // Don't keep the event loop alive solely for this timer.
    timer.unref?.();
    return timer;
  }

  private handleClose(agentId: string, ws: WebSocket): void {
    const entry = this.live.get(agentId);
    if (!entry || entry.ws !== ws) return; // already superseded
    this.beginOffline(agentId, 'connection closed');
  }

  /**
   * The control connection dropped: tear the (dead) socket + its streams down
   * immediately, but hold the "offline" status change + alert for the grace
   * window. If the agent reconnects before then (`register`), the blip is
   * swallowed; otherwise `finalizeOffline` fires. This is what stops a proxy
   * recycling the WebSocket every ~100 min from spamming offline alerts.
   */
  private beginOffline(agentId: string, reason: string): void {
    const entry = this.live.get(agentId);
    if (entry) {
      clearTimeout(entry.offlineTimer);
      this.live.delete(agentId);
      entry.mux.dispose();
      try {
        entry.ws.close();
      } catch {
        /* noop */
      }
    }
    // An expected OS-update restart: show it offline now (no grace) and tell OS Updates.
    if (this.updates?.expectsRestart(agentId)) {
      this.updates.connection(agentId, false);
      void this.finalizeOffline(agentId, 'restarting for OS updates');
      return;
    }
    // Already counting down toward offline — don't restart the clock.
    if (this.pendingOffline.has(agentId)) return;
    this.logger.log(
      `Agent ${agentId} disconnected (${reason}); waiting ${Math.round(fabricConfig.offlineGraceMs / 1000)}s for reconnect.`,
    );
    const timer = setTimeout(() => {
      this.pendingOffline.delete(agentId);
      void this.finalizeOffline(agentId, reason);
    }, fabricConfig.offlineGraceMs);
    timer.unref?.();
    this.pendingOffline.set(agentId, timer);
  }

  /** Commit the offline status + audit + alert (grace elapsed, or reconciled). */
  private async finalizeOffline(agentId: string, reason: string): Promise<void> {
    const t = this.pendingOffline.get(agentId);
    if (t) {
      clearTimeout(t);
      this.pendingOffline.delete(agentId);
    }
    if (this.live.has(agentId)) return; // reconnected in the meantime
    this.logger.log(`Agent ${agentId} offline (${reason}).`);
    const agent = await this.prisma.agent.findUnique({ where: { id: agentId } }).catch(() => null);
    // A tombstoned (deleting) agent is expected to go quiet as it uninstalls —
    // never flip it to "offline" or fire an offline alert for it.
    if (!agent || agent.status === 'revoked' || agent.status === 'offline' || agent.status === 'deleting') return;
    await this.prisma.agent
      .update({ where: { id: agentId }, data: { status: 'offline' } })
      .catch(() => undefined);
    // Live pages (Health, Updates) learn about it now rather than on their next poll.
    this.updates?.connection(agentId, false);
    await this.audit.record({
      action: 'fabric.agent.offline',
      target: agentId,
      meta: { name: agent.name, reason },
    });
    // Laptops/desktops (Health role "workstation") go offline all the time — that's
    // tracked as offline time on the Health page, not alerted. See docs/health-monitoring.md.
    if (this.health && (await this.health.quietOffline(agentId).catch(() => false))) return;
    // Cerebro restarted it for OS updates; OS Updates alerts if it doesn't come back.
    if (this.updates?.expectsRestart(agentId)) return;
    await this.notifications
      .dispatchAlert('fabric.agent_offline', {
        title: `Fabric agent offline: ${agent.name}`,
        body: `${agent.name}${agent.hostname ? ` (${agent.hostname})` : ''} stopped checking in (${reason}).`,
        dedupeKey: `fabric-offline:${agentId}`,
      })
      .catch(() => undefined);
  }
}
