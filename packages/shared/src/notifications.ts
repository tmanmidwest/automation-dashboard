/**
 * Outbound alerts / notifications.
 *
 * A notification is produced somewhere in the app (a failed backup, a lost
 * connection, later: a resource state change) and handed to the dispatcher,
 * which fans it out to every enabled channel that meets its severity bar.
 * Channels are the delivery mechanism (email, SMS via Textbelt, Signal).
 */

export type NotificationSeverity = 'info' | 'warning' | 'critical';

/** Ordered least → most urgent; index doubles as the comparison rank. */
export const NOTIFICATION_SEVERITIES: NotificationSeverity[] = ['info', 'warning', 'critical'];

/** Higher = more urgent. Used for min-severity gating per channel. */
export function severityRank(s: NotificationSeverity): number {
  return NOTIFICATION_SEVERITIES.indexOf(s);
}

export type NotificationChannelId = 'email' | 'textbelt' | 'signal';

export interface NotificationMessage {
  /** Short one-line headline (becomes the email subject / SMS lead). */
  title: string;
  /** Longer detail. Plain text; channels format as appropriate. */
  body: string;
  /** Defaults to 'info' when omitted. */
  severity?: NotificationSeverity;
  /** Origin tag, e.g. 'backup', 'connection', 'monitor'. */
  source?: string;
  /**
   * Stable key for rate-limiting: repeated messages with the same dedupeKey
   * within the throttle window are suppressed. Defaults to the title.
   */
  dedupeKey?: string;
  /** Where in Cerebro to act on it; email shows it as a button (path joined to APP_URL). */
  link?: { label: string; path: string };
  /** Key facts shown as label/value rows in email (Image, Current → new, CVEs…). */
  facts?: AlertFact[];
  /** Things it applies to, shown as chips (host names, stacks). */
  chips?: string[];
}

export interface AlertFact {
  label: string;
  value: string;
}

/**
 * A kind of alert the app can raise (backup failed, connector unreachable, …).
 * Types are defined in code; users override enabled/severity/channels per type.
 */
export interface AlertTypeDef {
  /** Stable id, e.g. 'backup.failure'. */
  key: string;
  label: string;
  description: string;
  /** Grouping label for the UI, e.g. 'Backups'. */
  category: string;
  defaultSeverity: NotificationSeverity;
  defaultEnabled: boolean;
  /** Channels this alert routes to out of the box. */
  defaultChannels: NotificationChannelId[];
  /**
   * True if this alert originates from a specific connector, so it can be muted
   * per connector (on the connector's detail page). System-wide alerts are false.
   */
  connectorScoped: boolean;
  /** True if this alert originates from an uptime monitor, so it can be muted per monitor. */
  monitorScoped?: boolean;
  /**
   * Wait this long before sending (a "down" alert). If the alert named by a
   * recovery type's `clears` arrives for the same subject first, neither is sent.
   */
  holdSec?: number;
  /** This is a recovery alert for that type: it cancels a held one, and is skipped if that one never went out. */
  clears?: string;
  /**
   * 'once': a dedupe key is delivered once, ever (the key names the thing, e.g. an
   * image digest). Default: once per throttle window.
   */
  repeat?: 'once';
  /** Sent right away ('now') or saved for the morning digest ('digest', the default). */
  defaultDelivery?: NotificationDelivery;
}

/** Per-type user configuration (overrides the type's defaults). */
export interface AlertRule {
  enabled: boolean;
  severity: NotificationSeverity;
  /** Which channels this alert is delivered to (the routing matrix row). */
  channels: NotificationChannelId[];
  /** 'now' = sent right away; 'digest' = held for the morning digest. */
  delivery: NotificationDelivery;
}

export type NotificationDelivery = 'now' | 'digest';

/** An alert type merged with its current (possibly overridden) rule — for the UI. */
export type AlertView = AlertTypeDef & AlertRule;
