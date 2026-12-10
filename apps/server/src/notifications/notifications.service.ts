import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { severityRank } from '@cerebro/shared';
import type {
  AlertRule,
  AlertTypeDef,
  AlertView,
  NotificationChannelId,
  NotificationMessage,
  NotificationSeverity,
} from '@cerebro/shared';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { LoggingService } from '../logging/logging.service';
import { TimelineBus } from '../timeline/timeline-bus';
import { mapNotificationRow } from '../timeline/timeline.mappers';
import { EmailChannel } from './channels/email.channel';
import { TextbeltChannel } from './channels/textbelt.channel';
import { SignalChannel } from './channels/signal.channel';
import { NotificationChannel } from './channels/notification-channel';
import { ALERT_TYPES, getAlertType } from './alerts/alert-registry';
import { METRIC_THRESHOLDS } from './alerts/metric-thresholds';
import { releaseDue, rollUp, stormActive, type HeldRow } from './delivery-logic';

type RoutableChannelId = 'email' | 'textbelt' | 'signal';
const ROUTABLE_CHANNELS: RoutableChannelId[] = ['email', 'textbelt', 'signal'];
const CHANNEL_LABELS: Record<RoutableChannelId, string> = {
  email: 'Email',
  textbelt: 'SMS',
  signal: 'Signal',
};

const DEFAULT_THROTTLE_SEC = 300;
const DEFAULT_DOWN_HOLD_SEC = 600;
const DEFAULT_QUIET: QuietConfig = {
  enabled: false,
  start: '22:00',
  end: '07:00',
  floor: 'critical',
  channels: ['textbelt', 'signal'],
};

interface ChannelConfig {
  enabled: boolean;
  recipients: string[];
}

interface ChannelView {
  enabled: boolean;
  recipients: string;
}

/** Quiet-hours window (Cerebro's time zone): during it, only alerts >= floor go to the listed channels. */
interface QuietConfig {
  enabled: boolean;
  start: string; // 'HH:MM'
  end: string; // 'HH:MM'
  floor: NotificationSeverity;
  channels: RoutableChannelId[];
}

/** Shape returned to the settings UI (recipients flattened to a string). */
export interface NotificationConfigView {
  email: ChannelView;
  textbelt: ChannelView & { endpoint: string; keySet: boolean };
  signal: ChannelView;
  throttleWindowSec: number;
  /** Seconds a connector/monitor/gateway "down" alert waits; a recovery inside it sends nothing. */
  downHoldSec: number;
  quiet: QuietConfig;
}

/** Shape accepted from the settings UI on save. */
export interface SaveNotificationConfig {
  email: ChannelView;
  textbelt: ChannelView & { endpoint?: string; key?: string };
  signal: ChannelView;
  throttleWindowSec: number;
  downHoldSec?: number;
  quiet: QuietConfig;
}

/** Minutes-since-midnight for 'HH:MM'. */
function hmToMinutes(s: string): number {
  const [h, m] = s.split(':').map((n) => parseInt(n, 10));
  return (h || 0) * 60 + (m || 0);
}

/** Is `now` (Cerebro's time zone) inside the [start,end) window, handling midnight wrap? */
function inQuietWindow(now: Date, start: string, end: string): boolean {
  const cur = now.getHours() * 60 + now.getMinutes();
  const s = hmToMinutes(start);
  const e = hmToMinutes(end);
  if (s === e) return false; // empty window
  return s < e ? cur >= s && cur < e : cur >= s || cur < e;
}

/** One channel's availability, for the alert matrix UI. */
export interface ChannelInfo {
  id: RoutableChannelId;
  label: string;
  enabled: boolean;
  /** Has recipients (email/textbelt/signal) so it can actually deliver. */
  ready: boolean;
}

export interface AlertsView {
  channels: ChannelInfo[];
  alerts: AlertView[];
}

/** One row of a saved alert-matrix update. */
export interface SaveAlertRule {
  key: string;
  enabled: boolean;
  severity: NotificationSeverity;
  channels: NotificationChannelId[];
}

/** A connector-scoped alert with its global effective rule + this connector's mute state. */
export interface ConnectorAlertView {
  key: string;
  label: string;
  description: string;
  category: string;
  globalEnabled: boolean;
  globalSeverity: NotificationSeverity;
  globalChannels: NotificationChannelId[];
  muted: boolean;
}

/**
 * The notification dispatcher and alert engine.
 *
 * Features raise alerts by type: `dispatchAlert('backup.failure', …)`. Each
 * alert type (see alert-registry) carries defaults; the user overrides its
 * enabled flag, severity, and the set of channels it routes to (the matrix).
 * Per-channel failures are logged, never thrown — one broken channel must not
 * stop the others or the caller.
 */
@Injectable()
export class NotificationsService implements OnModuleDestroy {
  private readonly channels: Record<RoutableChannelId, NotificationChannel>;
  /**
   * Fast-path dedupe: `${channelId}:${dedupeKey}` → epoch ms of last send. The
   * database (NotificationLog.dedupeKey) is the lasting record; this covers alerts
   * raised together before their history rows are written.
   */
  private readonly lastSent = new Map<string, number>();
  /** Held "down" alerts waiting out their hold: `${type}|${subject}` → timer. */
  private readonly holds = new Map<string, NodeJS.Timeout>();
  /** Held "down" alerts whose hold ran out and that went out, so their recovery should too. */
  private readonly downSent = new Set<string>();
  /** Burst guard: per channel, epoch ms of recent sends. */
  private readonly recentSends = new Map<RoutableChannelId, number[]>();
  private releasing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly logging: LoggingService,
    private readonly bus: TimelineBus,
    email: EmailChannel,
    textbelt: TextbeltChannel,
    signal: SignalChannel,
  ) {
    this.channels = { email, textbelt, signal };
  }

  /** Append a delivery outcome to the history table. Best-effort; never throws. */
  private recordHistory(p: {
    channel: RoutableChannelId;
    status: 'sent' | 'failed' | 'held' | 'throttled' | 'suppressed';
    msg: NotificationMessage;
    alertKey?: string;
    connectorId?: string;
    recipients?: number;
    detail?: string;
    heldFor?: 'quiet' | 'storm';
  }): Promise<void> {
    return this.prisma.notificationLog
      .create({
        data: {
          alertKey: p.alertKey ?? null,
          title: p.msg.title,
          severity: p.msg.severity ?? 'info',
          source: p.msg.source ?? null,
          channel: p.channel,
          status: p.status,
          recipients: p.recipients ?? 0,
          connectorId: p.connectorId ?? null,
          detail: p.detail ?? null,
          dedupeKey: p.msg.dedupeKey ?? null,
          body: p.status === 'held' ? p.msg.body : null,
          heldFor: p.status === 'held' ? (p.heldFor ?? 'quiet') : null,
        },
      })
      .then((row) => this.bus.publish(mapNotificationRow(row)))
      .catch(() => {
        /* history is best-effort */
      });
  }

  /** Recent notification delivery records, newest first (for the History view). */
  async getHistory(opts: { limit?: number; channel?: string; status?: string; before?: Date }) {
    const limit = Math.min(opts.limit ?? 100, 500);
    return this.prisma.notificationLog.findMany({
      where: {
        channel: opts.channel || undefined,
        status: opts.status || undefined,
        createdAt: opts.before ? { lt: opts.before } : undefined,
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }

  // ── Channel config ────────────────────────────────────────

  private parseRecipients(raw: string): string[] {
    return raw
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  private async channelConfig(id: RoutableChannelId): Promise<ChannelConfig> {
    return {
      enabled: (await this.settings.get<boolean>(`notify.${id}.enabled`)) ?? false,
      recipients: (await this.settings.get<string[]>(`notify.${id}.recipients`)) ?? [],
    };
  }

  private view(cfg: ChannelConfig): ChannelView {
    return { enabled: cfg.enabled, recipients: cfg.recipients.join(', ') };
  }

  async getConfig(): Promise<NotificationConfigView> {
    const email = await this.channelConfig('email');
    const textbelt = await this.channelConfig('textbelt');
    const signal = await this.channelConfig('signal');
    return {
      email: this.view(email),
      textbelt: {
        ...this.view(textbelt),
        endpoint: (await this.settings.get<string>('notify.textbelt.endpoint')) ?? '',
        keySet: await this.settings.hasSecret('notify.textbelt.key'),
      },
      signal: this.view(signal),
      throttleWindowSec:
        (await this.settings.get<number>('notify.throttle.windowSec')) ?? DEFAULT_THROTTLE_SEC,
      downHoldSec: (await this.settings.get<number>('notify.downHoldSec')) ?? DEFAULT_DOWN_HOLD_SEC,
      quiet: await this.quietConfig(),
    };
  }

  private async quietConfig(): Promise<QuietConfig> {
    return {
      enabled: (await this.settings.get<boolean>('notify.quiet.enabled')) ?? DEFAULT_QUIET.enabled,
      start: (await this.settings.get<string>('notify.quiet.start')) ?? DEFAULT_QUIET.start,
      end: (await this.settings.get<string>('notify.quiet.end')) ?? DEFAULT_QUIET.end,
      floor:
        (await this.settings.get<NotificationSeverity>('notify.quiet.floor')) ?? DEFAULT_QUIET.floor,
      channels:
        (await this.settings.get<RoutableChannelId[]>('notify.quiet.channels')) ??
        DEFAULT_QUIET.channels,
    };
  }

  async saveConfig(cfg: SaveNotificationConfig): Promise<void> {
    await this.settings.set('notify.email.enabled', cfg.email.enabled);
    await this.settings.set('notify.email.recipients', this.parseRecipients(cfg.email.recipients));

    await this.settings.set('notify.textbelt.enabled', cfg.textbelt.enabled);
    await this.settings.set(
      'notify.textbelt.recipients',
      this.parseRecipients(cfg.textbelt.recipients),
    );
    await this.settings.set('notify.textbelt.endpoint', (cfg.textbelt.endpoint ?? '').trim());
    // Blank key keeps the stored one (matches the SMTP password UX).
    if (cfg.textbelt.key) await this.settings.setSecret('notify.textbelt.key', cfg.textbelt.key.trim());

    await this.settings.set('notify.signal.enabled', cfg.signal.enabled);
    await this.settings.set('notify.signal.recipients', this.parseRecipients(cfg.signal.recipients));

    await this.settings.set('notify.throttle.windowSec', Math.max(0, cfg.throttleWindowSec));
    if (cfg.downHoldSec !== undefined) {
      await this.settings.set('notify.downHoldSec', Math.max(0, Math.min(3600, Number(cfg.downHoldSec) || 0)));
    }

    await this.settings.set('notify.quiet.enabled', cfg.quiet.enabled);
    await this.settings.set('notify.quiet.start', cfg.quiet.start);
    await this.settings.set('notify.quiet.end', cfg.quiet.end);
    await this.settings.set('notify.quiet.floor', cfg.quiet.floor);
    await this.settings.set(
      'notify.quiet.channels',
      cfg.quiet.channels.filter((c): c is RoutableChannelId =>
        ROUTABLE_CHANNELS.includes(c as RoutableChannelId),
      ),
    );
  }

  // ── Alert catalog ─────────────────────────────────────────

  private async alertRule(def: AlertTypeDef): Promise<AlertRule> {
    return {
      enabled: (await this.settings.get<boolean>(`notify.alert.${def.key}.enabled`)) ?? def.defaultEnabled,
      severity:
        (await this.settings.get<NotificationSeverity>(`notify.alert.${def.key}.severity`)) ??
        def.defaultSeverity,
      channels:
        (await this.settings.get<NotificationChannelId[]>(`notify.alert.${def.key}.channels`)) ??
        def.defaultChannels,
    };
  }

  /** The full catalog with current rules + channel availability, for the settings UI. */
  async getAlerts(): Promise<AlertsView> {
    const alerts = await Promise.all(
      ALERT_TYPES.map(async (def) => ({ ...def, ...(await this.alertRule(def)) })),
    );
    const channels = await Promise.all(
      ROUTABLE_CHANNELS.map(async (id) => {
        const cfg = await this.channelConfig(id);
        return { id, label: CHANNEL_LABELS[id], enabled: cfg.enabled, ready: cfg.recipients.length > 0 };
      }),
    );
    return { channels, alerts };
  }

  async saveAlerts(rules: SaveAlertRule[]): Promise<void> {
    for (const r of rules) {
      if (!getAlertType(r.key)) continue; // ignore unknown keys
      await this.settings.set(`notify.alert.${r.key}.enabled`, r.enabled);
      await this.settings.set(`notify.alert.${r.key}.severity`, r.severity);
      await this.settings.set(
        `notify.alert.${r.key}.channels`,
        r.channels.filter((c): c is RoutableChannelId => ROUTABLE_CHANNELS.includes(c as RoutableChannelId)),
      );
    }
  }

  // ── Per-connector alert overrides (mute) ──────────────────

  private async mutedAlerts(connectorId: string): Promise<string[]> {
    return (await this.settings.get<string[]>(`notify.connector.${connectorId}.mutedAlerts`)) ?? [];
  }

  private thresholdKey(connectorId: string, defId: string): string {
    return `notify.connector.${connectorId}.threshold.${defId}`;
  }

  /** A per-connector metric threshold (0 = no alert). See metric-thresholds.ts. */
  async connectorThreshold(connectorId: string, defId: string): Promise<number> {
    const v = await this.settings.get<number>(this.thresholdKey(connectorId, defId));
    if (v !== undefined) return v;
    // Back-compat: cost used `costThreshold` before thresholds were generalized.
    if (defId === 'cost') {
      return (await this.settings.get<number>(`notify.connector.${connectorId}.costThreshold`)) ?? 0;
    }
    return 0;
  }

  /** Connector-scoped alerts with their global rule + mute state + metric thresholds. */
  async getConnectorAlerts(
    connectorId: string,
  ): Promise<{ alerts: ConnectorAlertView[]; thresholds: Record<string, number> }> {
    const muted = new Set(await this.mutedAlerts(connectorId));
    const alerts = await Promise.all(
      ALERT_TYPES.filter((t) => t.connectorScoped).map(async (def) => {
        const rule = await this.alertRule(def);
        return {
          key: def.key,
          label: def.label,
          description: def.description,
          category: def.category,
          globalEnabled: rule.enabled,
          globalSeverity: rule.severity,
          globalChannels: rule.channels,
          muted: muted.has(def.key),
        };
      }),
    );
    const thresholds: Record<string, number> = {};
    for (const t of METRIC_THRESHOLDS) thresholds[t.id] = await this.connectorThreshold(connectorId, t.id);
    return { alerts, thresholds };
  }

  async saveConnectorAlertConfig(
    connectorId: string,
    cfg: { muted: string[]; thresholds?: Record<string, number> },
  ): Promise<void> {
    const valid = cfg.muted.filter((k) => getAlertType(k)?.connectorScoped);
    await this.settings.set(`notify.connector.${connectorId}.mutedAlerts`, [...new Set(valid)]);
    if (cfg.thresholds) {
      for (const t of METRIC_THRESHOLDS) {
        const v = cfg.thresholds[t.id];
        if (v !== undefined) {
          await this.settings.set(this.thresholdKey(connectorId, t.id), Math.max(0, Number(v) || 0));
        }
      }
    }
  }

  // ── Per-monitor alert overrides (mute) ────────────────────

  private async monitorMutedAlerts(monitorId: string): Promise<string[]> {
    return (await this.settings.get<string[]>(`notify.monitor.${monitorId}.mutedAlerts`)) ?? [];
  }

  /** Monitor-scoped alerts with their global rule + this monitor's mute state. */
  async getMonitorAlerts(monitorId: string): Promise<{ alerts: ConnectorAlertView[] }> {
    const muted = new Set(await this.monitorMutedAlerts(monitorId));
    const alerts = await Promise.all(
      ALERT_TYPES.filter((t) => t.monitorScoped).map(async (def) => {
        const rule = await this.alertRule(def);
        return {
          key: def.key,
          label: def.label,
          description: def.description,
          category: def.category,
          globalEnabled: rule.enabled,
          globalSeverity: rule.severity,
          globalChannels: rule.channels,
          muted: muted.has(def.key),
        };
      }),
    );
    return { alerts };
  }

  async saveMonitorMutes(monitorId: string, muted: string[]): Promise<void> {
    const valid = muted.filter((k) => getAlertType(k)?.monitorScoped);
    await this.settings.set(`notify.monitor.${monitorId}.mutedAlerts`, [...new Set(valid)]);
  }

  // ── Dispatch ──────────────────────────────────────────────

  /**
   * Raise an alert by type. Looks up the type's rule (enabled / severity /
   * channels), and if enabled, delivers to each configured channel. Never
   * throws — safe to call fire-and-forget from anywhere.
   */
  async dispatchAlert(
    typeKey: string,
    payload: {
      title: string;
      body: string;
      dedupeKey?: string;
      connectorId?: string;
      monitorId?: string;
      /** What the alert is about, so a recovery can cancel its held "down". Default: connector, monitor, else dedupe key. */
      subject?: string;
    },
  ): Promise<void> {
    const def = getAlertType(typeKey);
    if (!def) {
      await this.logging.warn('notify', `Unknown alert type "${typeKey}" — not sent.`);
      return;
    }
    const rule = await this.alertRule(def);
    if (!rule.enabled) return;
    // Per-connector mute: this connector opted out of this alert.
    if (payload.connectorId && def.connectorScoped) {
      const muted = await this.mutedAlerts(payload.connectorId);
      if (muted.includes(typeKey)) {
        await this.logging.debug(
          'notify',
          `Alert "${typeKey}" muted for connector ${payload.connectorId}`,
        );
        return;
      }
    }
    // Per-monitor mute: this uptime monitor opted out of this alert.
    if (payload.monitorId && def.monitorScoped) {
      const muted = await this.monitorMutedAlerts(payload.monitorId);
      if (muted.includes(typeKey)) {
        await this.logging.debug('notify', `Alert "${typeKey}" muted for monitor ${payload.monitorId}`);
        return;
      }
    }
    const msg: NotificationMessage = {
      title: payload.title,
      body: payload.body,
      severity: rule.severity,
      source: def.category,
      dedupeKey: payload.dedupeKey ?? typeKey,
    };
    const meta = { alertKey: def.key, connectorId: payload.connectorId };
    const subject = payload.subject ?? payload.connectorId ?? payload.monitorId ?? payload.dedupeKey ?? typeKey;

    // A recovery cancels its held "down". If that "down" never went out, the recovery doesn't either.
    if (def.clears) {
      const k = `${def.clears}|${subject}`;
      const pending = this.holds.get(k);
      if (pending) {
        clearTimeout(pending);
        this.holds.delete(k);
      }
      const downWent = this.downSent.delete(k);
      if (pending && !downWent) {
        await this.logging.debug('notify', `"${msg.title}" recovered inside the hold; neither alert sent.`);
        const first = rule.channels.find((c): c is RoutableChannelId => ROUTABLE_CHANNELS.includes(c as RoutableChannelId));
        if (first) {
          void this.recordHistory({ channel: first, status: 'suppressed', msg, ...meta, detail: 'Recovered before the down alert was due; neither sent' });
        }
        return;
      }
    }

    // A "down" waits out its hold (default 10 min) unless it already went out for this subject.
    if (def.holdSec && def.holdSec > 0) {
      const k = `${def.key}|${subject}`;
      const holdSec = (await this.settings.get<number>('notify.downHoldSec')) ?? def.holdSec;
      if (holdSec > 0 && !this.downSent.has(k)) {
        if (this.holds.has(k)) return; // already waiting
        const timer = setTimeout(() => {
          this.holds.delete(k);
          this.downSent.add(k);
          void this.sendToChannels(msg, rule.channels, meta, def).catch(() => undefined);
        }, holdSec * 1000);
        timer.unref?.();
        this.holds.set(k, timer);
        return;
      }
    }

    await this.sendToChannels(msg, rule.channels, meta, def);
  }

  onModuleDestroy(): void {
    for (const t of this.holds.values()) clearTimeout(t);
    this.holds.clear();
  }

  /** Deliver a message to the given channels, applying enablement, quiet hours + throttling. */
  private async sendToChannels(
    msg: NotificationMessage,
    channelIds: NotificationChannelId[],
    meta: { alertKey?: string; connectorId?: string } = {},
    def?: AlertTypeDef,
  ): Promise<void> {
    const windowSec =
      (await this.settings.get<number>('notify.throttle.windowSec')) ?? DEFAULT_THROTTLE_SEC;
    const quiet = await this.quietConfig();
    const quietNow = quiet.enabled && inQuietWindow(new Date(), quiet.start, quiet.end);
    const severity = msg.severity ?? 'info';

    for (const id of channelIds) {
      if (!ROUTABLE_CHANNELS.includes(id as RoutableChannelId)) continue;
      const channelId = id as RoutableChannelId;
      const cfg = await this.channelConfig(channelId);
      if (!cfg.enabled || cfg.recipients.length === 0) continue;
      // Quiet hours: on opted-in channels, hold anything below the floor severity.
      if (
        quietNow &&
        quiet.channels.includes(channelId) &&
        severityRank(severity) < severityRank(quiet.floor)
      ) {
        await this.logging.debug(
          'notify',
          `Quiet hours: held ${channelId} for "${msg.title}" (${severity})`,
        );
        if (await this.isDuplicate(channelId, msg, windowSec, def)) continue;
        this.markSent(channelId, msg);
        void this.recordHistory({ channel: channelId, status: 'held', msg, ...meta, recipients: cfg.recipients.length, detail: 'Held by quiet hours; sent in one roll-up when they end', heldFor: 'quiet' });
        continue;
      }
      if (await this.isDuplicate(channelId, msg, windowSec, def)) {
        await this.logging.debug('notify', `Throttled ${channelId} for "${msg.title}"`);
        void this.recordHistory({
          channel: channelId, status: 'throttled', msg, ...meta, recipients: cfg.recipients.length,
          detail: def?.repeat === 'once' ? 'Already sent once for this' : 'Suppressed by dedupe window',
        });
        continue;
      }
      // Burst guard: past the limit, hold the rest for one roll-up.
      const sends = this.recentSends.get(channelId) ?? [];
      this.recentSends.set(channelId, sends);
      if (stormActive(sends, Date.now())) {
        this.markSent(channelId, msg);
        void this.recordHistory({ channel: channelId, status: 'held', msg, ...meta, recipients: cfg.recipients.length, detail: 'Held by the burst guard; sent in one roll-up', heldFor: 'storm' });
        continue;
      }
      try {
        await this.channels[channelId].send(msg, cfg.recipients);
        this.markSent(channelId, msg);
        sends.push(Date.now());
        await this.logging.info(
          'notify',
          `Sent "${msg.title}" via ${channelId} to ${cfg.recipients.length} recipient(s)`,
        );
        void this.recordHistory({ channel: channelId, status: 'sent', msg, ...meta, recipients: cfg.recipients.length });
      } catch (err) {
        const m = err instanceof Error ? err.message : 'Unknown error';
        await this.logging.error('notify', `${channelId} send failed for "${msg.title}": ${m}`);
        void this.recordHistory({ channel: channelId, status: 'failed', msg, ...meta, recipients: cfg.recipients.length, detail: m });
      }
    }
  }

  /**
   * Every minute: send held alerts as one roll-up per channel, once quiet hours are
   * over or a burst has settled. Held rows live in the database, so a restart
   * doesn't lose them.
   */
  @Interval(60_000)
  async releaseHeld(): Promise<void> {
    if (this.releasing) return;
    this.releasing = true;
    try {
      const rows = await this.prisma.notificationLog.findMany({
        where: { status: 'held', releasedAt: null, heldFor: { not: null } },
        orderBy: { createdAt: 'asc' },
        take: 500,
      });
      if (!rows.length) return;
      const quiet = await this.quietConfig();
      const now = new Date();
      for (const channelId of ROUTABLE_CHANNELS) {
        const mine = rows.filter((r) => r.channel === channelId);
        if (!mine.length) continue;
        const quietNow = quiet.enabled && quiet.channels.includes(channelId) && inQuietWindow(now, quiet.start, quiet.end);
        const due = releaseDue(mine as (HeldRow & { id: string })[], now.getTime(), quietNow) as (HeldRow & { id: string })[];
        if (!due.length) continue;
        const cfg = await this.channelConfig(channelId);
        const ids = due.map((r) => r.id);
        if (!cfg.enabled || cfg.recipients.length === 0) {
          await this.prisma.notificationLog.updateMany({ where: { id: { in: ids } }, data: { releasedAt: now, detail: 'Held, then dropped: the channel was turned off' } });
          continue;
        }
        const msg = rollUp(due);
        try {
          await this.channels[channelId].send(msg, cfg.recipients);
          (this.recentSends.get(channelId) ?? []).push(Date.now());
          await this.prisma.notificationLog.updateMany({ where: { id: { in: ids } }, data: { releasedAt: now } });
          await this.recordHistory({ channel: channelId, status: 'sent', msg, alertKey: 'rollup', recipients: cfg.recipients.length, detail: `Roll-up of ${due.length} held alert${due.length === 1 ? '' : 's'}` });
          await this.logging.info('notify', `Sent a roll-up of ${due.length} held alert(s) via ${channelId}`);
        } catch (err) {
          const m = err instanceof Error ? err.message : 'Unknown error';
          await this.logging.error('notify', `${channelId} roll-up failed: ${m}`);
          // Keep them held; the next minute tries again.
        }
      }
    } catch (err) {
      await this.logging.warn('notify', `Releasing held alerts failed: ${err instanceof Error ? err.message : err}`);
    } finally {
      this.releasing = false;
    }
  }

  private throttleKey(id: string, msg: NotificationMessage): string {
    return `${id}:${msg.dedupeKey ?? msg.title}`;
  }

  /**
   * Was this already delivered (or held for a roll-up) on this channel? 'once' alerts:
   * ever. Others: within the throttle window. Checked in memory first, then in the
   * history table, so a restart doesn't send it again.
   */
  private async isDuplicate(id: RoutableChannelId, msg: NotificationMessage, windowSec: number, def?: AlertTypeDef): Promise<boolean> {
    const once = def?.repeat === 'once';
    if (!once && windowSec <= 0) return false;
    const last = this.lastSent.get(this.throttleKey(id, msg));
    if (last !== undefined && (once || Date.now() - last < windowSec * 1000)) return true;
    const key = msg.dedupeKey;
    if (!key) return false;
    const row = await this.prisma.notificationLog
      .findFirst({
        where: {
          channel: id,
          dedupeKey: key,
          status: { in: ['sent', 'held'] },
          ...(once ? {} : { createdAt: { gte: new Date(Date.now() - windowSec * 1000) } }),
        },
        select: { id: true },
      })
      .catch(() => null);
    return !!row;
  }

  private markSent(id: string, msg: NotificationMessage): void {
    this.lastSent.set(this.throttleKey(id, msg), Date.now());
  }

  /**
   * Send an ad-hoc notification with a custom title/body, not tied to a registered
   * alert type. Used by the shared tool catalog (the in-app assistant and the MCP
   * server) so a caller can push a one-off message. Routes to the given channels
   * (default: all routable channels), honouring channel enablement, quiet hours and
   * throttling. Never throws — per-channel failures are logged like any other alert.
   */
  async sendMessage(p: {
    title: string;
    body: string;
    severity?: NotificationSeverity;
    channels?: NotificationChannelId[];
  }): Promise<{ ok: boolean; channels: RoutableChannelId[] }> {
    const requested = p.channels && p.channels.length ? p.channels : ROUTABLE_CHANNELS;
    const targets = requested.filter((c): c is RoutableChannelId =>
      ROUTABLE_CHANNELS.includes(c as RoutableChannelId),
    );
    const msg: NotificationMessage = {
      title: p.title.trim() || 'Cerebro notification',
      body: p.body ?? '',
      severity: p.severity ?? 'info',
      source: 'assistant',
      dedupeKey: `adhoc:${p.title}`,
    };
    await this.sendToChannels(msg, targets, { alertKey: 'adhoc' });
    return { ok: true, channels: targets };
  }

  // ── Test ──────────────────────────────────────────────────

  /** Manual test send from the settings UI. Bypasses alert rules and throttling. */
  async test(channel: RoutableChannelId, to?: string): Promise<{ ok: boolean; message: string }> {
    const cfg = await this.channelConfig(channel);
    const recipients = to ? this.parseRecipients(to) : cfg.recipients;
    if (recipients.length === 0) {
      return { ok: false, message: 'No recipients configured for this channel.' };
    }
    const msg: NotificationMessage = {
      title: 'Cerebro test notification',
      body: 'If you received this, your Cerebro alert channel is configured correctly.',
      severity: 'info',
      source: 'test',
    };
    try {
      await this.channels[channel].send(msg, recipients);
      this.recordHistory({ channel, status: 'sent', msg, recipients: recipients.length });
      return { ok: true, message: `Test sent via ${channel} to ${recipients.join(', ')}.` };
    } catch (err) {
      const m = err instanceof Error ? err.message : 'Unknown error';
      await this.logging.error('notify', `Test ${channel} failed: ${m}`);
      this.recordHistory({ channel, status: 'failed', msg, recipients: recipients.length, detail: m });
      return { ok: false, message: m };
    }
  }
}
