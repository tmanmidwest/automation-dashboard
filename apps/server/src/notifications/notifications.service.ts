import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { severityRank } from '@cerebro/shared';
import { Prisma } from '@prisma/client';
import type {
  AlertFact,
  NotificationDelivery,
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
import { buildDigest, digestDue, linkFor, localDayKey, type DigestRow } from './digest-logic';
import { renderDigest } from './email-templates';

type RoutableChannelId = 'email' | 'textbelt' | 'signal';
const ROUTABLE_CHANNELS: RoutableChannelId[] = ['email', 'textbelt', 'signal'];
const CHANNEL_LABELS: Record<RoutableChannelId, string> = {
  email: 'Email',
  textbelt: 'SMS',
  signal: 'Signal',
};

const DEFAULT_THROTTLE_SEC = 300;
const DEFAULT_DOWN_HOLD_SEC = 600;
const DEFAULT_DIGEST: DigestConfig = { time: '07:00', days: 'daily', skipEmpty: true };

/** The morning digest's schedule (Cerebro's time zone). */
export interface DigestConfig {
  time: string; // 'HH:MM'
  days: 'daily' | 'weekdays';
  /** Skip the email when nothing needs the person and no update is waiting. */
  skipEmpty: boolean;
}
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
  digest: DigestConfig & { lastSentAt: string | null };
}

/** Shape accepted from the settings UI on save. */
export interface SaveNotificationConfig {
  email: ChannelView;
  textbelt: ChannelView & { endpoint?: string; key?: string };
  signal: ChannelView;
  throttleWindowSec: number;
  downHoldSec?: number;
  quiet: QuietConfig;
  digest?: DigestConfig;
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
  delivery?: NotificationDelivery;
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
  private readonly email: EmailChannel;
  private digesting = false;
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
    this.email = email;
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
    heldFor?: 'quiet' | 'storm' | 'digest';
    subject?: string;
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
          body: p.msg.body ? p.msg.body.slice(0, 4000) : null,
          subject: p.subject ?? null,
          extra:
            p.msg.facts?.length || p.msg.chips?.length || p.msg.link
              ? ({ facts: p.msg.facts ?? [], chips: p.msg.chips ?? [], link: p.msg.link ?? null } as unknown as Prisma.InputJsonValue)
              : undefined,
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
      digest: { ...(await this.digestConfig()), lastSentAt: (await this.settings.get<string>('notify.digest.lastAt')) ?? null },
    };
  }

  private async digestConfig(): Promise<DigestConfig> {
    const days = await this.settings.get<string>('notify.digest.days');
    return {
      time: (await this.settings.get<string>('notify.digest.time')) ?? DEFAULT_DIGEST.time,
      days: days === 'weekdays' ? 'weekdays' : 'daily',
      skipEmpty: (await this.settings.get<boolean>('notify.digest.skipEmpty')) ?? DEFAULT_DIGEST.skipEmpty,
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
    if (cfg.digest) {
      if (/^\d{2}:\d{2}$/.test(cfg.digest.time)) await this.settings.set('notify.digest.time', cfg.digest.time);
      await this.settings.set('notify.digest.days', cfg.digest.days === 'weekdays' ? 'weekdays' : 'daily');
      await this.settings.set('notify.digest.skipEmpty', !!cfg.digest.skipEmpty);
    }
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
      delivery:
        (await this.settings.get<NotificationDelivery>(`notify.alert.${def.key}.delivery`)) ??
        def.defaultDelivery ??
        'digest',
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
      if (r.delivery === 'now' || r.delivery === 'digest') {
        await this.settings.set(`notify.alert.${r.key}.delivery`, r.delivery);
      }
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
      /** Key facts for the email (label/value rows). */
      facts?: AlertFact[];
      /** What it applies to (hosts, stacks), shown as chips. */
      chips?: string[];
      /** Where to act on it, overriding the default page for this alert type. */
      link?: { label: string; path: string };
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
    const subject = payload.subject ?? payload.connectorId ?? payload.monitorId ?? payload.dedupeKey ?? typeKey;
    const link = payload.link ?? linkFor(def.key, payload.connectorId ?? null, payload.subject ?? payload.monitorId ?? null);
    if (link) msg.link = link;
    if (payload.facts?.length) msg.facts = payload.facts;
    if (payload.chips?.length) msg.chips = payload.chips;
    const meta = { alertKey: def.key, connectorId: payload.connectorId, subject };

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

    // Digest alerts wait for the morning email; the digest pairs downs with recoveries itself.
    if (rule.delivery === 'digest') {
      await this.queueForDigest(msg, rule.channels, meta, def);
      return;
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

  /** Save an alert for the morning digest on each of its channels (deduped like a send). */
  private async queueForDigest(
    msg: NotificationMessage,
    channelIds: NotificationChannelId[],
    meta: { alertKey?: string; connectorId?: string; subject?: string },
    def?: AlertTypeDef,
  ): Promise<void> {
    const windowSec = (await this.settings.get<number>('notify.throttle.windowSec')) ?? DEFAULT_THROTTLE_SEC;
    for (const id of channelIds) {
      if (!ROUTABLE_CHANNELS.includes(id as RoutableChannelId)) continue;
      const channelId = id as RoutableChannelId;
      const cfg = await this.channelConfig(channelId);
      if (!cfg.enabled || cfg.recipients.length === 0) continue;
      if (await this.isDuplicate(channelId, msg, windowSec, def)) continue;
      this.markSent(channelId, msg);
      void this.recordHistory({ channel: channelId, status: 'held', msg, ...meta, recipients: cfg.recipients.length, detail: 'Saved for the morning digest', heldFor: 'digest' });
    }
  }

  onModuleDestroy(): void {
    for (const t of this.holds.values()) clearTimeout(t);
    this.holds.clear();
  }

  /** Deliver a message to the given channels, applying enablement, quiet hours + throttling. */
  private async sendToChannels(
    msg: NotificationMessage,
    channelIds: NotificationChannelId[],
    meta: { alertKey?: string; connectorId?: string; subject?: string } = {},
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
  async tick(): Promise<void> {
    await this.sendDigest().catch(() => undefined);
    await this.releaseHeld();
  }

  /**
   * The morning digest. Once a day at the digest time (Cerebro's time zone), or now
   * when `force` is set ("Send a digest now"): everything saved for the digest,
   * plus the alerts that went out right away since the last one as a recap, grouped
   * into Needs you / Updates ready / Handled on their own, in one email. SMS and
   * Signal get one short summary line instead.
   */
  async sendDigest(force = false): Promise<{ sent: boolean; message: string }> {
    if (this.digesting) return { sent: false, message: 'A digest is already being sent.' };
    this.digesting = true;
    try {
      const cfg = await this.digestConfig();
      const now = new Date();
      const lastDay = (await this.settings.get<string>('notify.digest.lastDay')) ?? null;
      if (!force && !digestDue(now, cfg.time, lastDay, cfg.days)) return { sent: false, message: 'Not due yet.' };
      const lastAtRaw = await this.settings.get<string>('notify.digest.lastAt');
      const since = lastAtRaw ? new Date(lastAtRaw) : new Date(now.getTime() - 24 * 3600_000);

      const held = await this.prisma.notificationLog.findMany({
        where: { status: 'held', releasedAt: null, heldFor: { in: ['digest', 'quiet'] } },
        orderBy: { createdAt: 'asc' },
        take: 2000,
      });
      const recap = await this.prisma.notificationLog.findMany({
        where: {
          channel: 'email',
          status: 'sent',
          createdAt: { gt: since },
          alertKey: { notIn: ['rollup', 'digest', 'adhoc'] },
          NOT: { alertKey: null },
        },
        orderBy: { createdAt: 'asc' },
        take: 2000,
      });
      if (!force) {
        await this.settings.set('notify.digest.lastDay', localDayKey(now));
      }
      await this.settings.set('notify.digest.lastAt', now.toISOString());

      const toRow = (r: (typeof held)[number], wentOut: boolean): DigestRow => ({
        alertKey: r.alertKey ?? 'adhoc',
        title: r.title,
        body: r.body,
        severity: r.severity,
        subject: r.subject,
        connectorId: r.connectorId,
        createdAt: r.createdAt,
        wentOut,
        extra: (r.extra as DigestRow['extra']) ?? null,
      });
      const emailRows = [...held.filter((r) => r.channel === 'email').map((r) => toRow(r, false)), ...recap.map((r) => toRow(r, true))];
      const digest = buildDigest(emailRows, ALERT_TYPES, now);
      const nothing = digest.needs === 0 && digest.updates === 0;
      const release = async (ids: string[], detail: string) => {
        if (ids.length) await this.prisma.notificationLog.updateMany({ where: { id: { in: ids } }, data: { releasedAt: now, detail } });
      };

      if (!force && cfg.skipEmpty && nothing) {
        await release(held.map((r) => r.id), 'Digest skipped: nothing needed you');
        await this.logging.info('notify', `Morning digest skipped: nothing needs you (${emailRows.length} alert(s) handled on their own).`);
        return { sent: false, message: 'Nothing needs you, so the digest was skipped.' };
      }

      const results: string[] = [];
      const emailCfg = await this.channelConfig('email');
      if (emailCfg.enabled && emailCfg.recipients.length) {
        const next = cfg.days === 'weekdays' && (now.getDay() === 5 || now.getDay() === 6) ? `Monday at ${this.clock(cfg.time)}` : `tomorrow at ${this.clock(cfg.time)}`;
        const mail = renderDigest(digest, { since, next });
        try {
          await this.email.sendRendered(emailCfg.recipients, mail.subject, mail.html, mail.text);
          await release(held.filter((r) => r.channel === 'email').map((r) => r.id), 'Sent in the morning digest');
          await this.recordHistory({
            channel: 'email', status: 'sent', alertKey: 'digest', recipients: emailCfg.recipients.length,
            msg: { title: mail.subject, body: mail.text, severity: digest.needs ? 'warning' : 'info', source: 'digest' },
            detail: `Digest of ${digest.events} alert(s): ${digest.needs} need you, ${digest.updates} updates, ${digest.fyi} handled`,
          });
          results.push(`email to ${emailCfg.recipients.length}`);
        } catch (err) {
          const m = err instanceof Error ? err.message : 'Unknown error';
          await this.logging.error('notify', `Morning digest email failed: ${m}`);
          await this.recordHistory({ channel: 'email', status: 'failed', alertKey: 'digest', msg: { title: mail.subject, body: '', source: 'digest' }, detail: m });
          if (!force) await this.settings.set('notify.digest.lastDay', lastDay); // try again next minute
          return { sent: false, message: `The digest email failed: ${m}` };
        }
      }

      for (const channelId of ['textbelt', 'signal'] as RoutableChannelId[]) {
        const mine = held.filter((r) => r.channel === channelId);
        if (!mine.length) continue;
        const cc = await this.channelConfig(channelId);
        if (!cc.enabled || cc.recipients.length === 0) {
          await release(mine.map((r) => r.id), 'Held, then dropped: the channel was turned off');
          continue;
        }
        const d = buildDigest(mine.map((r) => toRow(r, false)), ALERT_TYPES, now);
        const top = d.items.filter((i) => i.section !== 'fyi').slice(0, 3).map((i) => `• ${i.title}`);
        const msg: NotificationMessage = {
          title: d.subject,
          body: [...top, emailCfg.enabled ? 'Details in the email digest.' : ''].filter(Boolean).join('\n'),
          severity: d.needs ? 'warning' : 'info',
          source: 'digest',
        };
        try {
          await this.channels[channelId].send(msg, cc.recipients);
          await release(mine.map((r) => r.id), 'Sent in the morning digest');
          await this.recordHistory({ channel: channelId, status: 'sent', alertKey: 'digest', msg, recipients: cc.recipients.length });
          results.push(CHANNEL_LABELS[channelId]);
        } catch (err) {
          await this.logging.error('notify', `${channelId} digest failed: ${err instanceof Error ? err.message : err}`);
        }
      }
      const message = results.length
        ? `Digest sent (${results.join(', ')}): ${digest.needs} need you, ${digest.updates} updates, ${digest.fyi} handled.`
        : 'No channel is set up to receive the digest.';
      await this.logging.info('notify', message);
      return { sent: results.length > 0, message };
    } finally {
      this.digesting = false;
    }
  }

  private clock(hm: string): string {
    const [h, m] = hm.split(':').map((n) => parseInt(n, 10));
    const d = new Date();
    d.setHours(h || 0, m || 0, 0, 0);
    return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  }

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
    /** 'digest' adds it to the next morning digest instead of sending now. */
    delivery?: NotificationDelivery;
  }): Promise<{ ok: boolean; channels: RoutableChannelId[]; delivery: NotificationDelivery }> {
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
    if (p.delivery === 'digest') {
      await this.queueForDigest(msg, targets, { alertKey: 'adhoc' });
      return { ok: true, channels: targets, delivery: 'digest' };
    }
    await this.sendToChannels(msg, targets, { alertKey: 'adhoc' });
    return { ok: true, channels: targets, delivery: 'now' };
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
