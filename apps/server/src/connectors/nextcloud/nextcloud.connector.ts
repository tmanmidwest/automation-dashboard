import type {
  Connector,
  ConnectorContext,
  ConnectorManifest,
  ConnectorOperation,
  ConnectorResource,
  ConnectorResourceDetail,
  ConnectorResourceKind,
  ConnectorDetailItem,
  ConnectorOverview,
  OverviewMetric,
  OperationProgress,
  OperationResult,
  TestConnectionResult,
} from '@cerebro/shared';
import type { SshConfig } from '../docker/docker-ssh';
import { NextcloudApi, NcGroup, NcServerInfo, NcUser } from './nextcloud-api';
import { LOG_TAIL_LINES, OCC_DEFAULTS, occSettings, parseNextcloudLog, parseSetupChecks, runOcc, sudoersSnippet, type LogGroup, type OccCommand, type SetupCheck } from './nextcloud-occ';

const SERVER_KIND = 'server';
const USER_KIND = 'user';
const GROUP_KIND = 'group';
const APP_KIND = 'app';
const WARNING_KIND = 'setup_check';
const LOG_KIND = 'log';

/** Server info is reused by the overview, the Server and Apps tabs; keep it briefly. */
const INFO_TTL_MS = 5 * 60_000;
/** Setup checks run Nextcloud's own self-tests (some make HTTP calls), so run them hourly at most. */
const CHECKS_TTL_MS = 60 * 60_000;
/** The log is re-read at most this often (one SSH `tail`). */
const LOG_TTL_MS = 5 * 60_000;
/** Apps a disable would break Nextcloud or lock admins out of; Cerebro refuses to disable these. */
const PROTECTED_APPS = new Set(['serverinfo', 'provisioning_api', 'settings', 'files', 'dav', 'cloud_federation_api', 'lookup_server_connector', 'oauth2', 'twofactor_backupcodes', 'workflowengine', 'theming', 'viewer']);

const KINDS: ConnectorResourceKind[] = [
  {
    id: SERVER_KIND, label: 'Server', deletable: false,
    actions: [
      { id: 'run-cron', label: 'Run background jobs now', mutating: true },
      { id: 'maintenance-on', label: 'Maintenance mode on', mutating: true, intent: 'destructive', confirm: 'Put Nextcloud in maintenance mode? Every user and sync client is locked out until you turn it off again.', showWhenStatus: ['online', 'update available'] },
      { id: 'maintenance-off', label: 'Maintenance mode off', mutating: true, showWhenStatus: ['maintenance'] },
      { id: 'recheck', label: 'Re-run setup checks + re-read log', mutating: false },
    ],
  },
  {
    id: USER_KIND, label: 'Users', deletable: true,
    actions: [
      { id: 'disable', label: 'Disable', mutating: true, intent: 'destructive', confirm: 'Disable this user? They are signed out and can\'t sign in or sync until re-enabled. Their files stay.', showWhenStatus: ['enabled', 'admin'] },
      { id: 'enable', label: 'Enable', mutating: true, showWhenStatus: ['disabled'] },
      { id: 'make-admin', label: 'Make admin', mutating: true, confirm: 'Give this user full Nextcloud administrator rights?', showWhenStatus: ['enabled'] },
      { id: 'revoke-admin', label: 'Revoke admin', mutating: true, intent: 'destructive', confirm: 'Remove administrator rights from this user?', showWhenStatus: ['admin'] },
      { id: 'resend-welcome', label: 'Resend welcome email', mutating: true, confirm: 'Email this user a new welcome message with a link to set their password?' },
    ],
  },
  { id: GROUP_KIND, label: 'Groups', deletable: true, actions: [] },
  {
    id: APP_KIND, label: 'Apps', deletable: false,
    actions: [
      { id: 'disable-app', label: 'Disable', mutating: true, intent: 'destructive', confirm: 'Disable this Nextcloud app? Features that depend on it stop working for everyone.', showWhenStatus: ['enabled', 'update available'] },
      { id: 'enable-app', label: 'Enable', mutating: true, showWhenStatus: ['disabled'] },
    ],
  },
  { id: WARNING_KIND, label: 'Security & setup warnings', deletable: false, actions: [] },
  { id: LOG_KIND, label: 'Log (warnings & errors)', deletable: false, actions: [] },
];

const OPERATIONS: ConnectorOperation[] = [
  {
    id: 'create-user',
    label: 'New user',
    description: 'Create a Nextcloud account. Leave the password blank and give an email to send a welcome link instead.',
    scope: 'create',
    kind: USER_KIND,
    icon: 'user-plus',
    submitLabel: 'Create user',
    fields: [
      { key: 'userid', label: 'Username', type: 'text', required: true, placeholder: 'jane', help: 'The login name. It can\'t be changed later.' },
      { key: 'displayName', label: 'Display name', type: 'text', required: false, placeholder: 'Jane Doe' },
      { key: 'email', label: 'Email', type: 'text', required: false, help: 'Needed if you leave the password blank: Nextcloud emails a link to set one.' },
      { key: 'password', label: 'Password', type: 'password', required: false, help: 'Must pass Nextcloud\'s password policy.' },
      { key: 'groups', label: 'Groups', type: 'text', required: false, placeholder: 'family, photos', help: 'Comma-separated group names. Groups that don\'t exist are created.' },
      { key: 'quota', label: 'Storage quota', type: 'text', required: false, placeholder: '50 GB', help: 'e.g. 5 GB, 500 MB, or "none" for unlimited. Blank = the server default.' },
      { key: 'isAdmin', label: 'Administrator', type: 'boolean', required: false, default: false },
    ],
  },
  {
    id: 'edit-user',
    label: 'Edit user',
    description: 'Change the display name, email, quota and group membership.',
    scope: 'resource',
    kind: USER_KIND,
    icon: 'sliders-horizontal',
    submitLabel: 'Save',
    prefill: true,
    fields: [
      { key: 'displayName', label: 'Display name', type: 'text', required: false },
      { key: 'email', label: 'Email', type: 'text', required: false },
      { key: 'quota', label: 'Storage quota', type: 'text', required: false, help: 'e.g. 5 GB, 500 MB, "none" for unlimited, or "default".' },
      { key: 'groups', label: 'Groups', type: 'textarea', required: false, help: 'Comma-separated. Groups you remove here are left; new names are created. Admin rights use the Make/Revoke admin buttons.' },
    ],
  },
  {
    id: 'set-password',
    label: 'Set password',
    description: 'Set a new password for this user. Their app passwords and sync clients keep working.',
    scope: 'resource',
    kind: USER_KIND,
    icon: 'key-round',
    submitLabel: 'Save password',
    fields: [{ key: 'password', label: 'New password', type: 'password', required: true }],
  },
  {
    id: 'create-group',
    label: 'New group',
    scope: 'create',
    kind: GROUP_KIND,
    icon: 'users',
    submitLabel: 'Create group',
    fields: [
      { key: 'groupid', label: 'Group name', type: 'text', required: true, placeholder: 'family' },
      { key: 'displayName', label: 'Display name', type: 'text', required: false },
    ],
  },
];

interface Cached<T> { at: number; value: T }

/** Pins + verifies the SSH host key (shared with the Docker connectors' TOFU pins). */
export type SshPinner = (ssh: SshConfig) => SshConfig;

/**
 * Nextcloud connector for a baremetal (or any) Nextcloud server, over its HTTP APIs:
 * serverinfo for health, version and updates; the Provisioning API for users, groups
 * and apps. Optional SSH runs a short allow-list of `occ` commands (setup checks,
 * maintenance mode, cron) through a sudoers rule. The version it reports feeds Posture's
 * NVD + endoflife.date checks. See docs/connectors/nextcloud.md.
 */
export class NextcloudConnector implements Connector {
  private infoCache = new Map<string, Cached<NcServerInfo>>();
  private checksCache = new Map<string, Cached<SetupCheck[]>>();
  private logCache = new Map<string, Cached<ReturnType<typeof parseNextcloudLog>>>();

  constructor(private readonly pin: SshPinner = (s) => s) {}

  manifest: ConnectorManifest = {
    id: 'nextcloud',
    name: 'Nextcloud',
    description:
      'Watch and manage a Nextcloud server (Docker or baremetal): version and pending updates, PHP and database, storage, active users, apps, ' +
      'and the admin page\'s security & setup warnings. Create and edit users and groups, set quotas and passwords, enable or disable users and apps, ' +
      'toggle maintenance mode and run background jobs. Its version feeds Posture\'s known-CVE and end-of-life checks.',
    version: '0.1.0',
    icon: 'nextcloud',
    configFields: [
      { key: 'baseUrl', label: 'Base URL', type: 'text', required: true, placeholder: 'https://cloud.example.com', help: 'The address you open Nextcloud at, including any sub-path (e.g. https://example.com/nextcloud).' },
      { key: 'username', label: 'Admin username', type: 'text', required: true, placeholder: 'cerebro', help: 'A dedicated admin account for Cerebro (it must be in the "admin" group).' },
      { key: 'appPassword', label: 'App password', type: 'password', secret: true, required: true, help: 'Signed in as that user: Personal settings → Security → Devices & sessions → Create new app password.' },
      { key: 'insecureSkipVerify', label: 'Skip TLS verification (self-signed HTTPS)', type: 'boolean', required: false, default: false },
      { key: 'sshHost', label: 'SSH host (optional)', type: 'text', required: false, placeholder: 'defaults to the Base URL\'s host', help: 'Only for the security & setup warnings, maintenance mode and "run background jobs". Leave all SSH fields blank to skip them.' },
      { key: 'sshPort', label: 'SSH port', type: 'number', required: false, placeholder: '22' },
      { key: 'sshUser', label: 'SSH user', type: 'text', required: false, placeholder: 'cerebro', help: 'An ordinary user. Its only extra right is the sudoers rule in the setup notes.' },
      { key: 'sshPassword', label: 'SSH password', type: 'password', secret: true, required: false, help: 'Provide this OR a private key.' },
      { key: 'sshPrivateKey', label: 'SSH private key (PEM)', type: 'textarea', secret: true, required: false },
      { key: 'occPath', label: 'Path to occ', type: 'text', required: false, placeholder: OCC_DEFAULTS.occPath },
      { key: 'phpPath', label: 'Path to php', type: 'text', required: false, placeholder: OCC_DEFAULTS.phpPath },
      { key: 'logPath', label: 'Path to nextcloud.log', type: 'text', required: false, placeholder: OCC_DEFAULTS.logPath, help: 'For the Log tab. It\'s "logfile" in config.php, or nextcloud.log in the data directory if that isn\'t set.' },
      { key: 'webUser', label: 'Web-server user', type: 'text', required: false, placeholder: OCC_DEFAULTS.webUser, help: 'The user that owns the Nextcloud files (www-data on Debian/Ubuntu, apache or nginx on others).' },
    ],
    resourceKinds: KINDS,
    operations: OPERATIONS,
    help: {
      overview:
        'Health, version and update status from Nextcloud\'s serverinfo app; users, groups and apps through the Provisioning API. ' +
        'With SSH set up, Cerebro also reads the admin Overview\'s security & setup warnings (occ setupchecks) and the recent warnings and errors in nextcloud.log, and can toggle maintenance mode and run cron.',
      setupSteps: [
        'In Nextcloud, create a user named "cerebro" and add it to the "admin" group.',
        'Sign in as that user, open Personal settings → Security → Devices & sessions, and create an app password named "Cerebro".',
        'Enter your Nextcloud address, "cerebro" and the app password here, then Test connection.',
        'Optional, for setup warnings, the log, maintenance mode and cron: on the Nextcloud machine create an ordinary user (sudo adduser --disabled-password cerebro), add Cerebro\'s SSH key or a password, and install the sudoers rule below with: sudo visudo -f /etc/sudoers.d/cerebro-nextcloud',
        'Fill in the SSH fields here. Adjust the occ path, php path, log path or web-server user if yours differ from the defaults, and use the matching paths in the sudoers rule. Find the log path with: sudo -u www-data php occ config:system:get logfile (blank means <datadirectory>/nextcloud.log).',
      ],
      requiredPermissions: [
        'Nextcloud: an account in the "admin" group (Nextcloud has no read-only admin role). Revoke the app password at any time to cut Cerebro off.',
        'SSH (optional): an ordinary login whose only sudo right is the six commands in the rule below (five occ/cron commands and one read of the log file), run as the web-server user.',
      ],
      notes:
        'Nextcloud can\'t be updated from Cerebro yet. Cerebro never disables core apps (serverinfo, provisioning_api, files, dav, settings and a few others) because that would break Nextcloud or this connector.',
      codeSamples: [
        { title: 'sudoers rule (defaults)', description: 'Change "cerebro", the paths and www-data to match your server.', language: 'text', code: sudoersSnippet('cerebro', OCC_DEFAULTS) },
        { title: 'Quick check from any machine on your LAN', language: 'bash', code: "curl -s -u cerebro:APP_PASSWORD -H 'OCS-APIRequest: true' 'https://YOUR-NEXTCLOUD/ocs/v2.php/apps/serverinfo/api/v1/info?format=json&skipApps=true' | head -c 1500" },
      ],
      referenceLinks: [
        { label: 'serverinfo app', url: 'https://github.com/nextcloud/serverinfo' },
        { label: 'User provisioning API', url: 'https://docs.nextcloud.com/server/latest/admin_manual/configuration_user/instruction_set_for_users.html' },
        { label: 'Security & setup warnings', url: 'https://docs.nextcloud.com/server/latest/admin_manual/configuration_server/security_setup_warnings.html' },
      ],
    },
  };

  // ── plumbing ────────────────────────────────────────────────────

  private api(ctx: ConnectorContext): NextcloudApi {
    return new NextcloudApi({
      baseUrl: str(ctx.config.baseUrl),
      username: str(ctx.config.username),
      appPassword: str(ctx.config.appPassword),
      insecureSkipVerify: bool(ctx.config.insecureSkipVerify),
    });
  }

  private key(ctx: ConnectorContext): string {
    return ctx.instanceId ?? `${str(ctx.config.baseUrl)}|${str(ctx.config.username)}`;
  }

  /** serverinfo, cached a few minutes per instance. `apps` = include the app-update check. */
  private async info(ctx: ConnectorContext, fresh = false): Promise<NcServerInfo> {
    const k = this.key(ctx);
    const hit = this.infoCache.get(k);
    if (!fresh && hit && Date.now() - hit.at < INFO_TTL_MS) return hit.value;
    const value = await this.api(ctx).serverInfo({ apps: true });
    this.infoCache.set(k, { at: Date.now(), value });
    return value;
  }

  /** SSH settings, or null when SSH isn't configured. */
  private ssh(ctx: ConnectorContext): SshConfig | null {
    const key = str(ctx.config.sshPrivateKey);
    const password = str(ctx.config.sshPassword);
    const user = str(ctx.config.sshUser);
    if (!user || (!key && !password)) return null;
    const host = str(ctx.config.sshHost) || hostOf(str(ctx.config.baseUrl));
    if (!host) return null;
    return this.pin({ host, port: Number(ctx.config.sshPort) || 22, username: user, privateKey: key || undefined, password: password || undefined });
  }

  private async occ(ctx: ConnectorContext, cmd: OccCommand, timeoutMs?: number) {
    const ssh = this.ssh(ctx);
    if (!ssh) throw new Error('This needs SSH: fill in the SSH user and a password or key on the connector, and install the sudoers rule from its setup notes.');
    return runOcc(ssh, cmd, occSettings(ctx.config), timeoutMs);
  }

  /** Setup checks (cached an hour). null = SSH not configured. Throws when SSH is set up but the run fails. */
  private async setupChecks(ctx: ConnectorContext, fresh = false): Promise<SetupCheck[] | null> {
    if (!this.ssh(ctx)) return null;
    const k = this.key(ctx);
    const hit = this.checksCache.get(k);
    if (!fresh && hit && Date.now() - hit.at < CHECKS_TTL_MS) return hit.value;
    const r = await this.occ(ctx, 'setupchecks', 180_000);
    // setupchecks exits non-zero when any check fails, but still prints the JSON.
    let checks: SetupCheck[];
    try {
      checks = parseSetupChecks(r.stdout);
    } catch (err) {
      throw new Error(r.ok ? (err instanceof Error ? err.message : String(err)) : r.message);
    }
    this.checksCache.set(k, { at: Date.now(), value: checks });
    return checks;
  }

  /** Recent log warnings/errors (cached a few minutes). null = SSH not configured. */
  private async logs(ctx: ConnectorContext, fresh = false): Promise<ReturnType<typeof parseNextcloudLog> | null> {
    if (!this.ssh(ctx)) return null;
    const k = this.key(ctx);
    const hit = this.logCache.get(k);
    if (!fresh && hit && Date.now() - hit.at < LOG_TTL_MS) return hit.value;
    const r = await this.occ(ctx, 'logTail', 60_000);
    if (!r.ok) {
      if (/No such file/i.test(r.message)) throw new Error(`Log file not found at ${occSettings(ctx.config).logPath}. Set "Path to nextcloud.log" on the connector (and in the sudoers rule).`);
      throw new Error(r.message);
    }
    const value = parseNextcloudLog(r.stdout);
    this.logCache.set(k, { at: Date.now(), value });
    return value;
  }

  // ── connector interface ─────────────────────────────────────────

  async testConnection(ctx: ConnectorContext): Promise<TestConnectionResult> {
    const api = this.api(ctx);
    try {
      const info = await api.serverInfo();
      const version = str(info.nextcloud?.system?.version) || '?';
      const upd = updateOf(info);
      const details: Record<string, string> = {
        version,
        php: str(info.server?.php?.version) || '?',
        database: [str(info.server?.database?.type), str(info.server?.database?.version)].filter(Boolean).join(' ') || '?',
        ...(upd.available ? { updateAvailable: upd.version || 'yes' } : {}),
      };
      let sshNote = '';
      if (this.ssh(ctx)) {
        try {
          const r = await this.occ(ctx, 'status', 30_000);
          sshNote = r.ok ? ' SSH + occ OK.' : ` SSH works but occ failed: ${r.message}`;
          details.ssh = r.ok ? 'ok' : 'occ failed';
        } catch (err) {
          sshNote = ` SSH failed: ${err instanceof Error ? err.message : String(err)}`;
          details.ssh = 'failed';
        }
      }
      ctx.log('info', `Nextcloud reachable: ${version}.${sshNote}`);
      return { ok: true, message: `Connected to Nextcloud ${version}${upd.available ? ` (update ${upd.version || 'available'})` : ''}.${sshNote}`, details };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Connection failed.';
      // A non-admin login can't read serverinfo; say so plainly rather than "HTTP 403".
      if (/not allowed|HTTP 403/i.test(message)) {
        const caps = await api.capabilities().catch(() => null);
        if (caps?.version?.string) return { ok: false, message: `Reached Nextcloud ${caps.version.string}, but this account isn't an admin. Add it to the "admin" group.` };
      }
      ctx.log('warn', `Nextcloud connection test failed: ${message}`);
      return { ok: false, message };
    }
  }

  async listResources(ctx: ConnectorContext, kind: string): Promise<ConnectorResource[]> {
    const api = this.api(ctx);
    if (kind === SERVER_KIND) {
      const info = await this.info(ctx).catch((err) => {
        if (/maintenance/i.test(String(err?.message))) return null;
        throw err;
      });
      return [serverToResource(info, str(ctx.config.baseUrl))];
    }
    if (kind === USER_KIND) {
      const users = await api.users();
      return users.map(userToResource).sort((a, b) => a.name.localeCompare(b.name));
    }
    if (kind === GROUP_KIND) {
      const groups = await api.groups();
      return groups.map(groupToResource).sort((a, b) => a.name.localeCompare(b.name));
    }
    if (kind === APP_KIND) {
      const [enabled, disabled, info] = await Promise.all([api.apps('enabled'), api.apps('disabled'), this.info(ctx).catch(() => null)]);
      const updates = appUpdates(info);
      return [
        ...enabled.map((id) => appToResource(id, true, updates[id])),
        ...disabled.map((id) => appToResource(id, false, undefined)),
      ].sort((a, b) => a.name.localeCompare(b.name));
    }
    if (kind === WARNING_KIND) {
      const checks = await this.setupChecks(ctx);
      if (!checks) {
        return [{ id: 'ssh-not-set-up', kind, name: 'Set up SSH to see these warnings', status: 'info', details: { detail: 'Cerebro reads them with "occ setupchecks" over SSH. See this connector\'s setup notes.' }, tags: {} }];
      }
      return checks
        .filter((c) => c.severity !== 'success')
        .map(checkToResource)
        .sort((a, b) => SEV_RANK[a.status as string] - SEV_RANK[b.status as string] || a.name.localeCompare(b.name));
    }
    if (kind === LOG_KIND) {
      const log = await this.logs(ctx);
      if (!log) {
        return [{ id: 'ssh-not-set-up', kind, name: 'Set up SSH to see the log', status: 'info', details: { detail: 'Cerebro reads the end of nextcloud.log over SSH. See this connector\'s setup notes.' }, tags: {} }];
      }
      if (!log.groups.length) {
        return [{ id: 'log-clean', kind, name: 'No warnings or errors', status: 'ok', details: { covers: coverText(log) }, tags: {} }];
      }
      return log.groups.map((g) => logToResource(g, log));
    }
    return [];
  }

  async describeResource(ctx: ConnectorContext, kind: string, resourceId: string): Promise<ConnectorResourceDetail> {
    if (kind === USER_KIND) {
      const u = await this.api(ctx).user(resourceId);
      const r = userToResource({ ...u, id: u.id ?? resourceId });
      return { id: resourceId, kind, name: r.name, status: r.status, groups: [{ title: 'User', items: items(r) }] };
    }
    if (kind === GROUP_KIND) {
      const m = await this.api(ctx).groupMembers(resourceId);
      return { id: resourceId, kind, name: resourceId, status: 'group', groups: [{ title: 'Members', items: (m?.users ?? []).map((u) => ({ label: u, value: '' })) }] };
    }
    if (kind === LOG_KIND) {
      const log = await this.logs(ctx);
      const g = log?.groups.find((x) => x.id === resourceId);
      if (!g || !log) return { id: resourceId, kind, name: 'No longer in the log', status: 'info', groups: [] };
      const sample: ConnectorDetailItem[] = Object.entries(g.sample).filter(([, v]) => v).map(([k, v]) => ({ label: k === 'remoteAddr' ? 'From' : k === 'reqId' ? 'Request id' : k[0].toUpperCase() + k.slice(1), value: String(v) }));
      return {
        id: resourceId, kind, name: g.message, status: g.level,
        groups: [
          { title: 'Summary', items: items(logToResource(g, log)) },
          ...(sample.length ? [{ title: 'Newest occurrence', items: sample }] : []),
        ],
      };
    }
    const r = (await this.listResources(ctx, kind)).find((x) => x.id === resourceId);
    return { id: resourceId, kind, name: r?.name ?? resourceId, status: r?.status, groups: [{ title: 'Details', items: r ? items(r) : [] }] };
  }

  async performAction(ctx: ConnectorContext, kind: string, resourceId: string, actionId: string): Promise<{ ok: boolean; message: string }> {
    const api = this.api(ctx);
    try {
      if (kind === SERVER_KIND) {
        if (actionId === 'recheck') {
          this.logCache.delete(this.key(ctx));
          const checks = await this.setupChecks(ctx, true);
          if (!checks) return { ok: false, message: 'Setup checks need SSH; see the setup notes.' };
          const bad = checks.filter((c) => c.severity === 'error' || c.severity === 'warning').length;
          return { ok: true, message: bad ? `${bad} warning${bad === 1 ? '' : 's'} — see the Security & setup warnings tab.` : 'All setup checks pass.' };
        }
        const cmd: OccCommand | null = actionId === 'run-cron' ? 'cron' : actionId === 'maintenance-on' ? 'maintenanceOn' : actionId === 'maintenance-off' ? 'maintenanceOff' : null;
        if (!cmd) return { ok: false, message: `Unsupported server action "${actionId}".` };
        const r = await this.occ(ctx, cmd, cmd === 'cron' ? 300_000 : 60_000);
        this.infoCache.delete(this.key(ctx));
        if (!r.ok) return { ok: false, message: r.message };
        ctx.log(cmd === 'cron' ? 'info' : 'warn', `Nextcloud: ${actionId} done.`);
        return { ok: true, message: cmd === 'cron' ? 'Background jobs ran.' : cmd === 'maintenanceOn' ? 'Maintenance mode is on — users are locked out until you turn it off.' : 'Maintenance mode is off.' };
      }
      if (kind === USER_KIND) {
        if (actionId === 'enable' || actionId === 'disable') {
          if (actionId === 'disable' && resourceId === str(ctx.config.username)) return { ok: false, message: 'That is the account Cerebro signs in with; disabling it would cut Cerebro off.' };
          await api.setUserEnabled(resourceId, actionId === 'enable');
          ctx.log('info', `Nextcloud user ${resourceId} ${actionId}d.`);
          return { ok: true, message: `User ${actionId}d.` };
        }
        if (actionId === 'make-admin') {
          await api.addToGroup(resourceId, 'admin');
          ctx.log('warn', `Nextcloud user ${resourceId} made admin.`);
          return { ok: true, message: 'Administrator rights granted.' };
        }
        if (actionId === 'revoke-admin') {
          if (resourceId === str(ctx.config.username)) return { ok: false, message: 'That is the account Cerebro signs in with; it needs to stay an admin.' };
          await api.removeFromGroup(resourceId, 'admin');
          ctx.log('warn', `Nextcloud user ${resourceId} admin revoked.`);
          return { ok: true, message: 'Administrator rights removed.' };
        }
        if (actionId === 'resend-welcome') {
          await api.resendWelcome(resourceId);
          return { ok: true, message: 'Welcome email sent.' };
        }
      }
      if (kind === APP_KIND && (actionId === 'enable-app' || actionId === 'disable-app')) {
        const enable = actionId === 'enable-app';
        if (!enable && PROTECTED_APPS.has(resourceId)) return { ok: false, message: `Cerebro won't disable "${resourceId}": Nextcloud or this connector depends on it.` };
        await api.setAppEnabled(resourceId, enable);
        this.infoCache.delete(this.key(ctx));
        ctx.log('warn', `Nextcloud app ${resourceId} ${enable ? 'enabled' : 'disabled'}.`);
        return { ok: true, message: `App ${enable ? 'enabled' : 'disabled'}.` };
      }
      return { ok: false, message: `Unsupported action "${actionId}".` };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Action failed.';
      ctx.log('error', `Nextcloud ${kind} ${actionId} failed: ${message}`);
      return { ok: false, message };
    }
  }

  async deleteResource(ctx: ConnectorContext, kind: string, resourceId: string): Promise<{ ok: boolean; message: string }> {
    const api = this.api(ctx);
    try {
      if (kind === USER_KIND) {
        if (resourceId === str(ctx.config.username)) return { ok: false, message: 'That is the account Cerebro signs in with.' };
        await api.deleteUser(resourceId);
        ctx.log('warn', `Nextcloud user ${resourceId} deleted (with their files).`);
        return { ok: true, message: 'User and their files deleted.' };
      }
      if (kind === GROUP_KIND) {
        if (resourceId === 'admin') return { ok: false, message: 'The admin group can\'t be deleted.' };
        await api.deleteGroup(resourceId);
        ctx.log('info', `Nextcloud group ${resourceId} deleted.`);
        return { ok: true, message: 'Group deleted (its members keep their accounts).' };
      }
      return { ok: false, message: `Cannot delete a ${kind}.` };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Delete failed.';
      ctx.log('error', `Nextcloud delete ${kind} failed: ${message}`);
      return { ok: false, message };
    }
  }

  async operationDefaults(ctx: ConnectorContext, operationId: string, resourceId: string | undefined): Promise<Record<string, unknown>> {
    if (operationId !== 'edit-user' || !resourceId) return {};
    const u = await this.api(ctx).user(resourceId);
    return {
      displayName: displayName(u),
      email: u.email ?? '',
      quota: quotaText(u.quota?.quota),
      groups: (u.groups ?? []).filter((g) => g !== 'admin').join(', '),
    };
  }

  async runOperation(ctx: ConnectorContext, operationId: string, resourceId: string | undefined, values: Record<string, unknown>, _onProgress: OperationProgress): Promise<OperationResult> {
    const api = this.api(ctx);
    try {
      if (operationId === 'create-user') {
        const userid = str(values.userid);
        if (!userid) return { ok: false, message: 'A username is required.' };
        const password = typeof values.password === 'string' ? values.password : '';
        const email = str(values.email);
        if (!password && !email) return { ok: false, message: 'Give either a password or an email (for the welcome link).' };
        const quota = parseQuota(values.quota);
        if (quota === undefined) return { ok: false, message: 'Quota must look like "5 GB", "500 MB" or "none".' };
        const groups = csv(values.groups);
        await this.ensureGroups(api, groups);
        await api.createUser({ userid, password: password || undefined, email: email || undefined, displayName: str(values.displayName) || undefined, groups, quota: quota || undefined });
        if (bool(values.isAdmin)) await api.addToGroup(userid, 'admin');
        ctx.log('info', `Nextcloud user ${userid} created${bool(values.isAdmin) ? ' (admin)' : ''}.`);
        return { ok: true, message: `User "${userid}" created${!password ? '; a welcome email is on its way' : ''}.`, createdResourceId: userid };
      }
      if (operationId === 'edit-user') {
        if (!resourceId) return { ok: false, message: 'Missing user reference.' };
        const u = await api.user(resourceId);
        const changes: string[] = [];
        const name = str(values.displayName);
        if (name && name !== displayName(u)) { await api.editUser(resourceId, 'displayname', name); changes.push('display name'); }
        const email = str(values.email);
        if (email !== (u.email ?? '')) { await api.editUser(resourceId, 'email', email); changes.push('email'); }
        if ('quota' in values) {
          const q = parseQuota(values.quota);
          if (q === undefined) return { ok: false, message: 'Quota must look like "5 GB", "500 MB", "none" or "default".' };
          const want = q || 'default';
          if (want !== quotaText(u.quota?.quota) && !(want === 'default' && quotaText(u.quota?.quota) === '')) { await api.editUser(resourceId, 'quota', want); changes.push('quota'); }
        }
        if ('groups' in values) {
          const want = new Set(csv(values.groups).filter((g) => g !== 'admin'));
          const have = new Set((u.groups ?? []).filter((g) => g !== 'admin'));
          const add = [...want].filter((g) => !have.has(g));
          const remove = [...have].filter((g) => !want.has(g));
          await this.ensureGroups(api, add);
          for (const g of add) await api.addToGroup(resourceId, g);
          for (const g of remove) await api.removeFromGroup(resourceId, g);
          if (add.length || remove.length) changes.push('groups');
        }
        ctx.log('info', `Nextcloud user ${resourceId} updated: ${changes.join(', ') || 'no changes'}.`);
        return { ok: true, message: changes.length ? `Saved ${changes.join(', ')}.` : 'Nothing changed.' };
      }
      if (operationId === 'set-password') {
        if (!resourceId) return { ok: false, message: 'Missing user reference.' };
        const password = typeof values.password === 'string' ? values.password : '';
        if (!password) return { ok: false, message: 'A password is required.' };
        await api.editUser(resourceId, 'password', password);
        ctx.log('info', `Nextcloud user ${resourceId} password set.`);
        return { ok: true, message: 'Password updated.' };
      }
      if (operationId === 'create-group') {
        const id = str(values.groupid);
        if (!id) return { ok: false, message: 'A group name is required.' };
        await api.createGroup(id, str(values.displayName) || undefined);
        ctx.log('info', `Nextcloud group ${id} created.`);
        return { ok: true, message: `Group "${id}" created.`, createdResourceId: id };
      }
      return { ok: false, message: `Unknown operation "${operationId}".` };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Operation failed.';
      ctx.log('error', `Nextcloud operation ${operationId} failed: ${message}`);
      return { ok: false, message };
    }
  }

  private async ensureGroups(api: NextcloudApi, groups: string[]): Promise<void> {
    if (!groups.length) return;
    const have = new Set((await api.groups()).map((g) => g.id));
    for (const g of groups) if (!have.has(g)) await api.createGroup(g);
  }

  async overview(ctx: ConnectorContext): Promise<ConnectorOverview> {
    const info = await this.info(ctx);
    const sys = info.nextcloud?.system ?? {};
    const upd = updateOf(info);
    const memTotal = num(sys.mem_total);
    const memFree = num(sys.mem_free);
    const checks = await this.setupChecks(ctx).catch(() => null);
    const log = await this.logs(ctx).catch(() => null);

    const metrics: OverviewMetric[] = [
      { key: 'activeUsers1h', label: 'Active (1h)', value: num(info.activeUsers?.last1hour) },
      { key: 'activeUsers24h', label: 'Active (24h)', value: num(info.activeUsers?.last24hours) },
      { key: 'users', label: 'Users', value: num(info.nextcloud?.storage?.num_users) },
      { key: 'files', label: 'Files', value: num(info.nextcloud?.storage?.num_files) },
      { key: 'freeSpaceGb', label: 'Free disk', value: round1(num(sys.freespace) / 1024 ** 3), unit: 'GB' },
      { key: 'dbSizeGb', label: 'Database', value: round2(num(info.server?.database?.size) / 1024 ** 3), unit: 'GB' },
      ...(memTotal > 0 ? [{ key: 'memUsedPct', label: 'Memory used', value: Math.round(((memTotal - memFree) / memTotal) * 100), unit: '%' }] : []),
      { key: 'shares', label: 'Shares', value: num(info.nextcloud?.shares?.num_shares) },
      { key: 'appUpdates', label: 'App updates', value: num(sys.apps?.num_updates_available) },
      { key: 'coreUpdate', label: 'Nextcloud update', value: upd.available ? 1 : 0 },
      ...(checks ? [
        { key: 'setupErrors', label: 'Setup errors', value: checks.filter((c) => c.severity === 'error').length },
        { key: 'setupWarnings', label: 'Setup warnings', value: checks.filter((c) => c.severity === 'warning').length },
      ] : []),
      ...(log ? [{ key: 'logErrors24h', label: 'Log errors (24h)', value: log.groups.filter((g) => g.level !== 'warning').reduce((n, g) => n + g.count24h, 0) }] : []),
    ];
    const version = str(sys.version) || '?';
    const guests = [{ name: `Nextcloud ${version}`, kind: SERVER_KIND, status: upd.available ? 'update available' : 'online', node: hostOf(str(ctx.config.baseUrl)) || 'nextcloud' }];
    return { metrics, guests };
  }

  invalidateCache(ctx: ConnectorContext): void {
    const k = this.key(ctx);
    this.infoCache.delete(k);
    this.checksCache.delete(k);
    this.logCache.delete(k);
  }
}

// ── mappers ───────────────────────────────────────────────────────

const SEV_RANK: Record<string, number> = { error: 0, warning: 1, info: 2, success: 3 };

function serverToResource(info: NcServerInfo | null, baseUrl: string): ConnectorResource {
  if (!info) return { id: 'server', kind: SERVER_KIND, name: hostOf(baseUrl) || 'Nextcloud', status: 'maintenance', details: { state: 'Maintenance mode (or unavailable)' }, tags: { state: 'maintenance' } };
  const sys = info.nextcloud?.system ?? {};
  const upd = updateOf(info);
  const memTotal = num(sys.mem_total);
  return {
    id: 'server',
    kind: SERVER_KIND,
    name: hostOf(baseUrl) || 'Nextcloud',
    status: upd.available ? 'update available' : 'online',
    details: {
      version: str(sys.version) || '—',
      update: upd.available ? `${upd.version || 'a newer release'} available` : 'up to date',
      php: str(info.server?.php?.version) || '—',
      php_memory_limit: bytesText(num(info.server?.php?.memory_limit)),
      web_server: str(info.server?.webserver) || '—',
      database: [str(info.server?.database?.type), str(info.server?.database?.version)].filter(Boolean).join(' ') || '—',
      database_size: bytesText(num(info.server?.database?.size)),
      free_disk: bytesText(num(sys.freespace)),
      // serverinfo reports memory in KiB.
      ...(memTotal ? { memory: `${bytesText((memTotal - num(sys.mem_free)) * 1024)} used of ${bytesText(memTotal * 1024)}` } : {}),
      load: Array.isArray(sys.cpuload) ? sys.cpuload.map((x) => num(x).toFixed(2)).join(' / ') : '—',
      users: num(info.nextcloud?.storage?.num_users),
      files: num(info.nextcloud?.storage?.num_files),
      active_last_hour: num(info.activeUsers?.last1hour),
      apps_installed: num(sys.apps?.num_installed),
      app_updates: num(sys.apps?.num_updates_available),
    },
    tags: { version: str(sys.version) || '?' },
  };
}

function userToResource(u: NcUser): ConnectorResource {
  const admin = (u.groups ?? []).includes('admin');
  const disabled = u.enabled === false;
  const q = u.quota ?? {};
  const limit = quotaText(q.quota);
  return {
    id: u.id,
    kind: USER_KIND,
    name: displayName(u) && displayName(u) !== u.id ? `${displayName(u)} (${u.id})` : u.id,
    status: disabled ? 'disabled' : admin ? 'admin' : 'enabled',
    details: {
      username: u.id,
      email: u.email || '—',
      admin: admin ? 'Yes' : 'No',
      enabled: disabled ? 'No' : 'Yes',
      last_login: u.lastLogin ? relMs(u.lastLogin) : 'never',
      storage_used: bytesText(num(q.used)),
      quota: limit || 'default',
      ...(typeof q.relative === 'number' && limit && limit !== 'none' ? { quota_used: `${q.relative}%` } : {}),
      groups: (u.groups ?? []).join(', ') || '—',
      backend: u.backend || '—',
    },
    tags: { role: admin ? 'admin' : 'user', ...(disabled ? { state: 'disabled' } : {}), ...(u.backend && u.backend !== 'Database' ? { backend: u.backend } : {}) },
  };
}

function groupToResource(g: NcGroup): ConnectorResource {
  return {
    id: g.id,
    kind: GROUP_KIND,
    name: g.displayname && g.displayname !== g.id ? `${g.displayname} (${g.id})` : g.id,
    status: g.disabled ? 'some disabled' : 'group',
    details: { members: num(g.usercount), disabled_members: num(g.disabled) },
    tags: g.id === 'admin' ? { role: 'admin' } : {},
  };
}

function appToResource(id: string, enabled: boolean, update: string | undefined): ConnectorResource {
  return {
    id,
    kind: APP_KIND,
    name: id,
    status: !enabled ? 'disabled' : update ? 'update available' : 'enabled',
    details: { enabled: enabled ? 'Yes' : 'No', ...(update ? { update_to: update } : {}) },
    tags: { state: enabled ? 'enabled' : 'disabled', ...(update ? { update: 'yes' } : {}) },
  };
}

function checkToResource(c: SetupCheck): ConnectorResource {
  return {
    // Check ids look like "security/OCA\\Settings\\SetupChecks\\Https"; keep them URL-safe.
    id: c.id.replace(/[^A-Za-z0-9_.-]+/g, '-'),
    kind: WARNING_KIND,
    name: c.name,
    status: c.severity,
    details: { severity: c.severity, category: c.category, detail: c.description || '—', ...(c.link ? { docs: c.link } : {}) },
    tags: { severity: c.severity, category: c.category },
  };
}

function logToResource(g: LogGroup, log: { lines: number; from?: string; to?: string }): ConnectorResource {
  return {
    id: g.id,
    kind: LOG_KIND,
    name: g.message || '(no message)',
    status: g.level,
    details: {
      level: g.level,
      app: g.app,
      count: g.count,
      last_24h: g.count24h,
      last_seen: g.lastSeen ? relMs(Date.parse(g.lastSeen)) : '—',
      first_seen: g.firstSeen ? relMs(Date.parse(g.firstSeen)) : '—',
      ...(g.sample.exception ? { exception: g.sample.exception } : {}),
      ...(g.sample.file ? { where: g.sample.file } : {}),
      ...(g.sample.url ? { request: `${g.sample.method ?? ''} ${g.sample.url}`.trim() } : {}),
      ...(g.sample.user ? { user: g.sample.user } : {}),
      covers: coverText(log),
    },
    tags: { level: g.level, app: g.app },
  };
}

/** "last 5000 lines, Nov 25 → now" — how far back the tab looks. */
function coverText(log: { lines: number; from?: string; to?: string }): string {
  const d = (iso?: string) => (iso && Number.isFinite(Date.parse(iso)) ? new Date(iso).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '?');
  return `last ${log.lines} log lines (max ${LOG_TAIL_LINES}), ${d(log.from)} to ${d(log.to)}`;
}

// ── helpers (exported ones are used by Posture and the tests) ──────

/** Core update state from serverinfo's `update` block (absent on old serverinfo versions). */
export function updateOf(info: NcServerInfo | null): { available: boolean; version: string } {
  const u = info?.nextcloud?.system?.update;
  const available = u?.available === true || u?.available === 'true' || u?.available === '1';
  return { available, version: available ? str(u?.available_version) : '' };
}

/** app id → newest version, from serverinfo's app_updates (an object, or [] when none). */
export function appUpdates(info: NcServerInfo | null): Record<string, string> {
  const a = info?.nextcloud?.system?.apps?.app_updates;
  if (!a || Array.isArray(a)) return {};
  return Object.fromEntries(Object.entries(a).map(([k, v]) => [k, String(v)]));
}

/** "5 GB" / "500MB" / "none" / "default" / "" → the value Nextcloud's quota field takes; undefined = invalid. */
export function parseQuota(v: unknown): string | undefined {
  const t = String(v ?? '').trim();
  if (!t || /^default$/i.test(t)) return '';
  if (/^(none|unlimited)$/i.test(t)) return 'none';
  const m = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb)?$/i.exec(t);
  if (!m) return undefined;
  return `${m[1]} ${(m[2] ?? 'B').toUpperCase()}`;
}

/** A user's quota limit for display: bytes → "5 GB"; -3 (unlimited) → "none"; unset → "". */
export function quotaText(q: unknown): string {
  if (q === undefined || q === null || q === '' || q === 'default') return '';
  if (q === 'none' || Number(q) === -3) return 'none';
  const n = Number(q);
  if (!Number.isFinite(n)) return String(q);
  if (n < 0) return '';
  return bytesText(n);
}

function displayName(u: NcUser): string {
  return u.displayname ?? u['display-name'] ?? '';
}

function items(r: ConnectorResource): ConnectorDetailItem[] {
  return Object.entries(r.details ?? {}).map(([k, v]) => ({ label: k.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()), value: String(v ?? '—') }));
}

function csv(v: unknown): string[] {
  return [...new Set(String(v ?? '').split(/[\n,]+/).map((s) => s.trim()).filter(Boolean))];
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function bytesText(n: number): string {
  if (!n || n < 0) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, '')} ${u[i]}`;
}

function relMs(ms: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
}

function bool(v: unknown): boolean {
  return v === true || v === 'true' || v === 'on' || v === 1 || v === '1';
}
