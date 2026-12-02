import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';

/** Cap a buffered HTTP response body so a hostile/compromised host can't OOM us. */
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
/** Users fetched per page from /cloud/users/details. */
const USER_PAGE = 200;
/** Hard stop on paging, so a misbehaving server can't loop us forever. */
const MAX_USERS = 20_000;

export interface NextcloudAuth {
  /** Base URL of the server, e.g. https://cloud.example.com (or with a sub-path). */
  baseUrl: string;
  /** Login name of the (admin) user Cerebro signs in as. */
  username: string;
  /** An app password for that user (Personal settings → Security → Devices & sessions). */
  appPassword: string;
  /** Accept a self-signed HTTPS certificate. */
  insecureSkipVerify?: boolean;
}

export class NextcloudApiError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

/** The OCS envelope every /ocs/v2.php call returns with format=json. */
interface OcsEnvelope<T> {
  ocs?: { meta?: { status?: string; statuscode?: number; message?: string | null }; data?: T };
}

/** GET /ocs/v2.php/apps/serverinfo/api/v1/info — the fields Cerebro reads. Shapes vary a
 *  little between Nextcloud versions (numbers sometimes arrive as strings), so every
 *  reader goes through num()/str(). */
export interface NcServerInfo {
  nextcloud?: {
    system?: {
      version?: string;
      freespace?: number | string;
      cpuload?: (number | string)[];
      cpunum?: number | string;
      mem_total?: number | string;
      mem_free?: number | string;
      swap_total?: number | string;
      swap_free?: number | string;
      apps?: { num_installed?: number | string; num_updates_available?: number | string; app_updates?: Record<string, string> | unknown[] };
      update?: { lastupdatedat?: number | string; available?: boolean | string; available_version?: string };
    };
    storage?: { num_users?: number | string; num_files?: number | string; num_storages?: number | string; num_storages_local?: number | string; num_storages_home?: number | string; num_storages_other?: number | string };
    shares?: { num_shares?: number | string; num_shares_user?: number | string; num_shares_groups?: number | string; num_shares_link?: number | string; num_fed_shares_sent?: number | string };
  };
  server?: {
    webserver?: string;
    php?: { version?: string; memory_limit?: number | string; max_execution_time?: number | string; upload_max_filesize?: number | string; opcache?: unknown };
    database?: { type?: string; version?: string; size?: number | string };
  };
  activeUsers?: { last5minutes?: number | string; last1hour?: number | string; last24hours?: number | string };
}

/** One entry of /cloud/users/details (also GET /cloud/users/{id}). */
export interface NcUser {
  id: string;
  enabled?: boolean;
  /** Epoch milliseconds; 0 = never. */
  lastLogin?: number;
  backend?: string;
  email?: string | null;
  displayname?: string;
  'display-name'?: string;
  quota?: { free?: number; used?: number; total?: number; relative?: number; quota?: number | string };
  groups?: string[];
  subadmin?: string[];
  language?: string;
}

/** One entry of /cloud/groups/details. */
export interface NcGroup {
  id: string;
  displayname?: string;
  usercount?: number;
  disabled?: number;
  canAdd?: boolean;
  canRemove?: boolean;
}

/** /cloud/capabilities — only the version block is used (connection-test fallback). */
export interface NcCapabilities {
  version?: { major?: number; minor?: number; micro?: number; string?: string; edition?: string };
}

/**
 * A small Nextcloud OCS client: serverinfo (monitoring) + the Provisioning API (users,
 * groups, apps). Every call is HTTP Basic with an app password and the
 * `OCS-APIRequest: true` header Nextcloud requires for OCS. Uses /ocs/v2.php so HTTP
 * status codes are real (v1 answers 200 with the error in the body).
 * See docs/connectors/nextcloud.md.
 */
export class NextcloudApi {
  constructor(private readonly auth: NextcloudAuth) {}

  // ── monitoring ──────────────────────────────────────────────────

  /** serverinfo with the core-update check. `apps` adds the app-update check, which asks
   *  the Nextcloud app store from the server (slower), so the connection test leaves it off. */
  serverInfo(opts: { apps?: boolean } = {}): Promise<NcServerInfo> {
    return this.ocs<NcServerInfo>('GET', `/ocs/v2.php/apps/serverinfo/api/v1/info?skipUpdate=false&skipApps=${opts.apps ? 'false' : 'true'}`);
  }

  capabilities(): Promise<NcCapabilities> {
    return this.ocs<NcCapabilities>('GET', '/ocs/v2.php/cloud/capabilities');
  }

  // ── users ───────────────────────────────────────────────────────

  /** Every user with details, paged. */
  async users(): Promise<NcUser[]> {
    const out: NcUser[] = [];
    for (let offset = 0; offset < MAX_USERS; offset += USER_PAGE) {
      const page = await this.ocs<{ users?: Record<string, NcUser> | NcUser[] }>('GET', `/ocs/v2.php/cloud/users/details?limit=${USER_PAGE}&offset=${offset}`);
      const list = Array.isArray(page?.users) ? page.users : Object.entries(page?.users ?? {}).map(([id, u]) => ({ ...u, id: u?.id ?? id }));
      out.push(...list.filter((u) => u && u.id));
      if (list.length < USER_PAGE) break;
    }
    return out;
  }

  user(id: string): Promise<NcUser> {
    return this.ocs<NcUser>('GET', `/ocs/v2.php/cloud/users/${enc(id)}`);
  }

  createUser(v: { userid: string; password?: string; email?: string; displayName?: string; groups?: string[]; quota?: string }): Promise<{ id?: string }> {
    const form: [string, string][] = [['userid', v.userid]];
    if (v.password) form.push(['password', v.password]);
    if (v.email) form.push(['email', v.email]);
    if (v.displayName) form.push(['displayName', v.displayName]);
    if (v.quota) form.push(['quota', v.quota]);
    for (const g of v.groups ?? []) form.push(['groups[]', g]);
    return this.ocs('POST', '/ocs/v2.php/cloud/users', form);
  }

  /** Edit one field: email | displayname | quota | password | phone | address | website | twitter | language | locale. */
  editUser(id: string, key: string, value: string): Promise<void> {
    return this.ocs('PUT', `/ocs/v2.php/cloud/users/${enc(id)}`, [['key', key], ['value', value]]);
  }

  setUserEnabled(id: string, enabled: boolean): Promise<void> {
    return this.ocs('PUT', `/ocs/v2.php/cloud/users/${enc(id)}/${enabled ? 'enable' : 'disable'}`);
  }

  deleteUser(id: string): Promise<void> {
    return this.ocs('DELETE', `/ocs/v2.php/cloud/users/${enc(id)}`);
  }

  addToGroup(id: string, group: string): Promise<void> {
    return this.ocs('POST', `/ocs/v2.php/cloud/users/${enc(id)}/groups`, [['groupid', group]]);
  }

  removeFromGroup(id: string, group: string): Promise<void> {
    return this.ocs('DELETE', `/ocs/v2.php/cloud/users/${enc(id)}/groups`, [['groupid', group]]);
  }

  /** Re-send the welcome email (lets a user set their own password). */
  resendWelcome(id: string): Promise<void> {
    return this.ocs('POST', `/ocs/v2.php/cloud/users/${enc(id)}/welcome`);
  }

  // ── groups ──────────────────────────────────────────────────────

  async groups(): Promise<NcGroup[]> {
    const d = await this.ocs<{ groups?: NcGroup[] }>('GET', '/ocs/v2.php/cloud/groups/details?limit=1000');
    return Array.isArray(d?.groups) ? d.groups.filter((g) => g && g.id) : [];
  }

  createGroup(id: string, displayName?: string): Promise<void> {
    const form: [string, string][] = [['groupid', id]];
    if (displayName) form.push(['displayname', displayName]);
    return this.ocs('POST', '/ocs/v2.php/cloud/groups', form);
  }

  deleteGroup(id: string): Promise<void> {
    return this.ocs('DELETE', `/ocs/v2.php/cloud/groups/${enc(id)}`);
  }

  groupMembers(id: string): Promise<{ users?: string[] }> {
    return this.ocs('GET', `/ocs/v2.php/cloud/groups/${enc(id)}`);
  }

  // ── apps ────────────────────────────────────────────────────────

  async apps(filter: 'enabled' | 'disabled'): Promise<string[]> {
    const d = await this.ocs<{ apps?: string[] | Record<string, string> }>('GET', `/ocs/v2.php/cloud/apps?filter=${filter}`);
    const a = d?.apps;
    return Array.isArray(a) ? a.map(String) : Object.values(a ?? {}).map(String);
  }

  setAppEnabled(id: string, enabled: boolean): Promise<void> {
    return this.ocs(enabled ? 'POST' : 'DELETE', `/ocs/v2.php/cloud/apps/${enc(id)}`);
  }

  // ── transport ───────────────────────────────────────────────────

  /** One OCS call; resolves with the envelope's `data`. `form` is sent url-encoded. */
  private async ocs<T>(method: string, path: string, form?: [string, string][]): Promise<T> {
    const sep = path.includes('?') ? '&' : '?';
    const env = await this.request<OcsEnvelope<T>>(method, `${path}${sep}format=json`, form);
    const meta = env?.ocs?.meta;
    // v2 already returns a real HTTP status; a few endpoints still say "failure" in meta.
    if (meta && meta.status === 'failure') {
      throw new NextcloudApiError(`Nextcloud refused: ${meta.message || `code ${meta.statuscode ?? '?'}`}`, meta.statuscode);
    }
    return (env?.ocs?.data ?? (undefined as unknown)) as T;
  }

  private request<T>(method: string, path: string, form?: [string, string][]): Promise<T> {
    let url: URL;
    try {
      url = new URL(this.base() + path);
    } catch {
      return Promise.reject(new NextcloudApiError('Invalid Nextcloud base URL.'));
    }
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;

    const headers: Record<string, string> = {
      Authorization: `Basic ${Buffer.from(`${this.auth.username}:${this.auth.appPassword}`).toString('base64')}`,
      'OCS-APIRequest': 'true',
      Accept: 'application/json',
    };
    let payload: string | undefined;
    if (form) {
      payload = new URLSearchParams(form).toString();
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      headers['Content-Length'] = Buffer.byteLength(payload).toString();
    }

    const options: https.RequestOptions = {
      method,
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      headers,
      // serverinfo asks the app store for app updates, which can take a while.
      timeout: 30_000,
      ...(isHttps && this.auth.insecureSkipVerify ? { rejectUnauthorized: false } : {}),
    };

    return new Promise((resolve, reject) => {
      const req = transport.request(options, (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (c: Buffer) => {
          total += c.length;
          if (total > MAX_RESPONSE_BYTES) return void req.destroy(new NextcloudApiError('Nextcloud response exceeded the size limit.'));
          chunks.push(c);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 0;
          if (status === 401) return reject(new NextcloudApiError('Sign-in failed — check the username and app password.', status));
          if (status === 403) return reject(new NextcloudApiError('Nextcloud says this user is not allowed — the connector needs an admin account.', status));
          if (status === 503) return reject(new NextcloudApiError('Nextcloud is in maintenance mode or unavailable (HTTP 503).', status));
          let parsed: unknown;
          try {
            parsed = text ? JSON.parse(text) : undefined;
          } catch {
            if (status < 200 || status >= 300) return reject(new NextcloudApiError(`Nextcloud returned HTTP ${status}: ${text.slice(0, 200)}`, status));
            return reject(new NextcloudApiError('Could not parse the Nextcloud response as JSON (is the base URL right?).', status));
          }
          if (status < 200 || status >= 300) {
            const msg = (parsed as OcsEnvelope<unknown>)?.ocs?.meta?.message;
            return reject(new NextcloudApiError(`Nextcloud returned HTTP ${status}${msg ? `: ${msg}` : ''}`, status));
          }
          resolve(parsed as T);
        });
      });
      req.on('timeout', () => req.destroy(new NextcloudApiError('Nextcloud request timed out.')));
      req.on('error', (err) => reject(err instanceof NextcloudApiError ? err : new NextcloudApiError(friendly(err))));
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  private base(): string {
    return String(this.auth.baseUrl ?? '').trim().replace(/\/+$/, '');
  }
}

function enc(v: string): string {
  return encodeURIComponent(v);
}

function friendly(err: Error & { code?: string }): string {
  switch (err.code) {
    case 'ECONNREFUSED': return 'Connection refused — is the Nextcloud URL and port right?';
    case 'ENOTFOUND': return 'Host not found — check the Nextcloud URL.';
    case 'ETIMEDOUT': return 'Connection timed out.';
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
      return 'The server\'s certificate is not trusted — turn on "Skip TLS verification" for a self-signed certificate.';
    default: return err.message || 'Request failed.';
  }
}
