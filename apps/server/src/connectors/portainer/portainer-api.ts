import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';

/** Cap a buffered response so a hostile/compromised server can't OOM us. */
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export interface PortainerAuth {
  /** Portainer origin, e.g. https://portainer.lan:9443 */
  baseUrl: string;
  /** Access token (My account → Access tokens), sent as X-API-Key. */
  apiToken: string;
  /** Accept a self-signed HTTPS certificate (Portainer's default on :9443). */
  insecureSkipVerify?: boolean;
}

export class PortainerApiError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

/** GET /api/system/status (2.x) or /api/status (older). */
export interface PortainerStatus {
  Version?: string;
  InstanceID?: string;
}

/** An environment from GET /api/endpoints. Type: 1 Docker, 2 Agent, 4 Edge agent, 5/6/7 Kubernetes. */
export interface PortainerEndpoint {
  Id: number;
  Name: string;
  Type?: number;
  URL?: string;
  PublicURL?: string;
  /** 1 up, 2 down. */
  Status?: number;
}

/** A stack from GET /api/stacks. Type: 1 swarm, 2 compose, 3 kubernetes. Status: 1 active, 2 inactive. */
export interface PortainerStack {
  Id: number;
  Name: string;
  Type?: number;
  EndpointId: number;
  EntryPoint?: string;
  Status?: number;
  Env?: { name: string; value: string }[] | null;
  GitConfig?: {
    URL?: string;
    ReferenceName?: string;
    ConfigFilePath?: string;
    Authentication?: { Username?: string } | null;
  } | null;
  CreationDate?: number;
  UpdateDate?: number;
  ProjectPath?: string;
}

/** The subset of the Docker /info reply (proxied by Portainer) used to match hosts. */
export interface PortainerDockerInfo {
  ID?: string;
  Name?: string;
}

/**
 * Minimal Portainer API client. The importer reads environments, stacks, a
 * stack's compose file, and each environment's Docker engine id (to match it to
 * one of Cerebro's own Docker connectors). The only writes are the two an adopt
 * in place needs: delete the stack, and put it back if the adopt rolls back.
 */
export class PortainerApi {
  constructor(private readonly auth: PortainerAuth) {}

  async status(): Promise<PortainerStatus> {
    try {
      return await this.get<PortainerStatus>('/api/system/status');
    } catch (err) {
      if (err instanceof PortainerApiError && err.status === 404) return this.get<PortainerStatus>('/api/status');
      throw err;
    }
  }

  async endpoints(): Promise<PortainerEndpoint[]> {
    const r = await this.get<PortainerEndpoint[]>('/api/endpoints?excludeSnapshots=true');
    return Array.isArray(r) ? r : [];
  }

  async stacks(): Promise<PortainerStack[]> {
    const r = await this.get<PortainerStack[]>('/api/stacks');
    return Array.isArray(r) ? r : [];
  }

  async stack(id: number): Promise<PortainerStack> {
    return this.get<PortainerStack>(`/api/stacks/${encodeURIComponent(String(id))}`);
  }

  /** The compose text exactly as written in Portainer's editor (or the Git file it last deployed). */
  async stackFile(id: number): Promise<string> {
    const r = await this.get<{ StackFileContent?: string }>(`/api/stacks/${encodeURIComponent(String(id))}/file`);
    return String(r?.StackFileContent ?? '');
  }

  /** Docker /info for an environment, proxied through Portainer. */
  async dockerInfo(endpointId: number): Promise<PortainerDockerInfo> {
    return this.get<PortainerDockerInfo>(`/api/endpoints/${encodeURIComponent(String(endpointId))}/docker/info`);
  }

  // ── writes (adopt in place only: docs/portainer-import.md) ─────────

  /**
   * Delete a stack. Portainer runs `docker compose down` on its project (volumes
   * are left alone) and removes the stack's folder under /data/compose/<id>.
   */
  async deleteStack(id: number, endpointId: number): Promise<void> {
    await this.request('DELETE', `/api/stacks/${encodeURIComponent(String(id))}?endpointId=${encodeURIComponent(String(endpointId))}`, undefined, 180_000);
  }

  /**
   * Create a standalone (Compose) stack from compose text — how Cerebro puts a
   * stack back in Portainer when an adopt is rolled back. Portainer 2.19+ has
   * /api/stacks/create/standalone/string; older versions take POST /api/stacks.
   */
  async createStandaloneStack(endpointId: number, name: string, compose: string, env: { name: string; value: string }[]): Promise<PortainerStack> {
    const ep = encodeURIComponent(String(endpointId));
    try {
      return await this.request<PortainerStack>('POST', `/api/stacks/create/standalone/string?endpointId=${ep}`,
        { name, stackFileContent: compose, env, fromAppTemplate: false }, 600_000);
    } catch (err) {
      if (!(err instanceof PortainerApiError) || (err.status !== 404 && err.status !== 405)) throw err;
      return this.request<PortainerStack>('POST', `/api/stacks?type=2&method=string&endpointId=${ep}`,
        { Name: name, StackFileContent: compose, Env: env }, 600_000);
    }
  }

  // ── transport ─────────────────────────────────────────────────────

  private get<T>(path: string): Promise<T> {
    return this.request<T>('GET', path);
  }

  private async request<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown, timeoutMs = 20000): Promise<T> {
    let url: URL;
    try {
      url = new URL(path, this.baseUrl());
    } catch {
      throw new PortainerApiError('Invalid Portainer URL.');
    }
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
    const options: https.RequestOptions = {
      method,
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      headers: {
        Accept: 'application/json',
        'X-API-Key': this.auth.apiToken,
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) } : {}),
      },
      timeout: timeoutMs,
      ...(isHttps && this.auth.insecureSkipVerify ? { rejectUnauthorized: false } : {}),
    };

    const { status, text } = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = transport.request(options, (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (c: Buffer) => {
          total += c.length;
          if (total > MAX_RESPONSE_BYTES) return void req.destroy(new PortainerApiError('Portainer response exceeded the size limit.'));
          chunks.push(c);
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('timeout', () => req.destroy(new PortainerApiError('Portainer request timed out.')));
      req.on('error', (err: NodeJS.ErrnoException) => {
        if (err instanceof PortainerApiError) return reject(err);
        reject(new PortainerApiError(friendly(err)));
      });
      req.end(payload);
    });

    if (status === 401 || status === 403) {
      throw new PortainerApiError('Portainer rejected the access token — check it in My account → Access tokens (an admin token can read every stack).', status);
    }
    if (status < 200 || status >= 300) {
      let detail = text.slice(0, 200);
      try { const j = JSON.parse(text) as { message?: string; details?: string }; detail = j.details || j.message || detail; } catch { /* not JSON */ }
      throw new PortainerApiError(`Portainer returned HTTP ${status}: ${detail}`, status);
    }
    try {
      return (text ? JSON.parse(text) : {}) as T;
    } catch {
      throw new PortainerApiError('Could not parse the Portainer response as JSON.', status);
    }
  }

  private baseUrl(): string {
    const b = (this.auth.baseUrl || '').trim().replace(/\/+$/, '');
    return /^https?:\/\//i.test(b) ? `${b}/` : `https://${b}/`;
  }
}

function friendly(err: Error & { code?: string }): string {
  if (err.code === 'ECONNREFUSED') return 'Connection refused — is Portainer running and the URL/port (default 9443) correct?';
  if (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN') return 'Host could not be resolved — check the Portainer URL.';
  if (err.code === 'ETIMEDOUT') return 'Connection timed out.';
  if (err.code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || err.code === 'SELF_SIGNED_CERT_IN_CHAIN' || err.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') {
    return 'TLS certificate not trusted — enable "Accept self-signed certificate" (Portainer uses one by default on :9443).';
  }
  return err.message || 'Portainer request failed.';
}

/** Portainer's stack type code → a name. */
export function stackTypeName(t?: number): 'swarm' | 'compose' | 'kubernetes' | 'unknown' {
  return t === 1 ? 'swarm' : t === 2 ? 'compose' : t === 3 ? 'kubernetes' : 'unknown';
}

/** Portainer's stack status code → a name. */
export function stackStatusName(s?: number): 'active' | 'inactive' | 'unknown' {
  return s === 1 ? 'active' : s === 2 ? 'inactive' : 'unknown';
}

/** `refs/heads/main` → `main`, `refs/tags/v1` → `v1`. */
export function shortGitRef(ref?: string): string {
  const r = String(ref ?? '').trim();
  return r.replace(/^refs\/(heads|tags)\//, '') || 'main';
}
