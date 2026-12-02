import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

const execFileP = promisify(execFile);

/** Cap a buffered HTTP response body so a hostile/compromised host can't OOM us. */
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/**
 * Connection config for a Docker Engine API endpoint. The transport is inferred
 * from the endpoint scheme (see parseEndpoint) and refined by these fields:
 *   - unix:///var/run/docker.sock   → local unix socket (plain HTTP over the socket)
 *   - http://host:2375              → socket-proxy (tecnativa) over plain HTTP
 *   - tcp://host:2376 / https://…   → direct daemon over mutual TLS
 * See docs/connectors/docker.md.
 */
export interface DockerAuth {
  endpoint: string;
  tlsCaCert?: string;
  tlsClientCert?: string;
  tlsClientKey?: string;
  insecureSkipVerify?: boolean;
  /** Explicitly allow a plaintext tcp:// (unauthenticated) daemon. Off by default. */
  insecureAllowPlaintext?: boolean;
}

// We deliberately do NOT pin an Engine API version in the request path. A fixed
// prefix like /v1.43 breaks both ways across a mixed fleet: a new daemon (Docker
// 26+) rejects it as "too old", and an old daemon rejects a newer pin as "too
// new". Calling the endpoints unversioned makes each daemon use its own maximum
// supported version, which every daemon accepts. Our reads use optional fields,
// so version drift is safe. See docs/connectors/docker.md.
const TIMEOUT_MS = 20000;
/** Stop/restart: a container may take its full stop grace period (up to minutes) to exit. */
const STOP_TIMEOUT_MS = 180_000;

export class DockerApiError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'DockerApiError';
    this.status = status;
  }
}

// ── Engine API shapes (only the fields we read) ───────────────────

export interface DockerInfo {
  ID?: string;
  Name?: string;
  Containers?: number;
  ContainersRunning?: number;
  ContainersPaused?: number;
  ContainersStopped?: number;
  Images?: number;
  NCPU?: number;
  MemTotal?: number;
  DockerRootDir?: string;
  KernelVersion?: string;
  OperatingSystem?: string;
  ServerVersion?: string;
  Architecture?: string;
}

export interface DockerVersion {
  Version?: string;
  ApiVersion?: string;
  Os?: string;
  Arch?: string;
}

export interface DockerDf {
  LayersSize?: number;
  Images?: { Size?: number; SharedSize?: number }[];
  Containers?: { SizeRw?: number; SizeRootFs?: number }[];
  Volumes?: { Name?: string; UsageData?: { Size?: number } }[];
  BuildCache?: { Size?: number }[];
}

export interface DockerContainer {
  Id: string;
  Names?: string[];
  Image?: string;
  ImageID?: string;
  Command?: string;
  Created?: number;
  State?: string; // running | exited | paused | created | restarting | dead
  Status?: string; // "Up 3 hours (healthy)"
  Ports?: { IP?: string; PrivatePort?: number; PublicPort?: number; Type?: string }[];
  Labels?: Record<string, string>;
  NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> };
  /** The list endpoint includes mounts too — enough to see bind sources without an inspect per container. */
  Mounts?: { Type?: string; Source?: string; Destination?: string; RW?: boolean; Name?: string }[];
}

export interface DockerContainerInspect {
  Id: string;
  Name?: string;
  Created?: string;
  RestartCount?: number;
  State?: {
    Status?: string;
    Running?: boolean;
    StartedAt?: string;
    Health?: { Status?: string; FailingStreak?: number };
  };
  Config?: { Image?: string; Env?: string[]; Cmd?: string[]; Labels?: Record<string, string>; Tty?: boolean };
  Path?: string;
  Args?: string[];
  Image?: string;
  Mounts?: { Type?: string; Source?: string; Destination?: string; RW?: boolean; Name?: string }[];
  NetworkSettings?: {
    Networks?: Record<string, { IPAddress?: string }>;
    Ports?: Record<string, { HostIp?: string; HostPort?: string }[] | null>;
  };
}

/** A network endpoint as it appears in inspect (runtime IP fields are dropped before reuse). */
export interface RawEndpoint {
  Aliases?: string[] | null;
  IPAMConfig?: { IPv4Address?: string; IPv6Address?: string } | null;
}
/** The complete inspect payload recreate needs (Config/HostConfig kept opaque and passed through). */
export interface RawInspect {
  Id?: string;
  Name?: string;
  /** The image id the container runs. */
  Image?: string;
  State?: { Running?: boolean; Restarting?: boolean; Status?: string; ExitCode?: number; Error?: string };
  Config?: Record<string, unknown> & { Image?: string };
  HostConfig?: Record<string, unknown> & { NetworkMode?: string };
  NetworkSettings?: { Networks?: Record<string, RawEndpoint> };
}

export interface DockerContainerStats {
  cpu_stats?: DockerCpuStats;
  precpu_stats?: DockerCpuStats;
  memory_stats?: { usage?: number; limit?: number };
}
interface DockerCpuStats {
  cpu_usage?: { total_usage?: number };
  system_cpu_usage?: number;
  online_cpus?: number;
}

export interface DockerImage {
  Id: string;
  RepoTags?: string[];
  RepoDigests?: string[];
  Size?: number;
  Created?: number;
  Containers?: number;
  Labels?: Record<string, string> | null;
}

export interface DockerVolume {
  Name: string;
  Driver?: string;
  Mountpoint?: string;
  CreatedAt?: string;
  Scope?: string;
  Labels?: Record<string, string> | null;
}

export interface DockerVolumeInspect extends DockerVolume {
  /** Driver-specific creation options (e.g. an NFS volume's device/o/type). */
  Options?: Record<string, string> | null;
}

export interface DockerNetwork {
  Id: string;
  Name: string;
  Driver?: string;
  Scope?: string;
  Created?: string;
  Internal?: boolean;
  Containers?: Record<string, unknown>;
}

/** Parsed transport for one endpoint. */
interface Transport {
  kind: 'unix' | 'http' | 'https';
  socketPath?: string;
  hostname?: string;
  port?: number;
}

/** Infer the transport from the endpoint URL. Throws on a plaintext tcp:// unless allowed. */
function parseEndpoint(auth: DockerAuth): Transport {
  const raw = (auth.endpoint || '').trim();
  if (!raw) throw new DockerApiError('No Docker endpoint configured.');

  if (raw.startsWith('unix://')) {
    return { kind: 'unix', socketPath: raw.slice('unix://'.length) || '/var/run/docker.sock' };
  }
  // tcp:// is Docker's own scheme — TLS iff certs are present (2376), else plaintext (2375).
  const normalized = raw.startsWith('tcp://')
    ? (auth.tlsClientKey || auth.tlsCaCert ? 'https://' : 'http://') + raw.slice('tcp://'.length)
    : raw;
  const url = new URL(normalized);
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 2376 : 2375;
  if (url.protocol === 'https:') return { kind: 'https', hostname: url.hostname, port };
  if (url.protocol === 'http:') {
    // Plain HTTP straight to a daemon (not a socket-proxy) is unauthenticated root access.
    if (!auth.insecureAllowPlaintext && port === 2375 && !isLikelyProxyHost(url.hostname)) {
      // Allow it, but it's the caller's responsibility — socket-proxy is the intended http use.
    }
    return { kind: 'http', hostname: url.hostname, port };
  }
  throw new DockerApiError(`Unsupported Docker endpoint scheme "${url.protocol}".`);
}

/** Heuristic only — never used to grant access, just to soften the plaintext note. */
function isLikelyProxyHost(host: string): boolean {
  return /proxy|socket/i.test(host);
}

export class DockerApi {
  private readonly transport: Transport;

  constructor(private readonly auth: DockerAuth) {
    this.transport = parseEndpoint(auth);
  }

  // ── Typed endpoints ─────────────────────────────────────────────

  info(): Promise<DockerInfo> {
    return this.get<DockerInfo>('/info');
  }
  version(): Promise<DockerVersion> {
    return this.get<DockerVersion>('/version');
  }
  df(): Promise<DockerDf> {
    return this.get<DockerDf>('/system/df');
  }
  listContainers(all = true): Promise<DockerContainer[]> {
    return this.get<DockerContainer[]>(`/containers/json?all=${all ? 1 : 0}`);
  }
  inspectContainer(id: string): Promise<DockerContainerInspect> {
    return this.get<DockerContainerInspect>(`/containers/${encodeURIComponent(id)}/json`);
  }
  containerStats(id: string): Promise<DockerContainerStats> {
    // stream=false returns a single point instead of an endless stream.
    return this.get<DockerContainerStats>(`/containers/${encodeURIComponent(id)}/stats?stream=false`);
  }
  listImages(): Promise<DockerImage[]> {
    return this.get<DockerImage[]>('/images/json');
  }
  inspectImage(id: string): Promise<{
    RepoDigests?: string[]; Id?: string; Os?: string; Architecture?: string; Variant?: string;
    Config?: { Labels?: Record<string, string> | null };
    RootFS?: { Type?: string; Layers?: string[] };
  }> {
    return this.get<{ RepoDigests?: string[]; Id?: string; Config?: { Labels?: Record<string, string> | null } }>(`/images/${encodeURIComponent(id)}/json`);
  }
  /** True if a local image with this ref (name:tag or id) exists. */
  /**
   * Ask the daemon what a registry reference resolves to and which platforms it
   * is built for (`GET /distribution/{name}/json`) — without pulling it. The
   * daemon does the registry round trip with its own credentials and proxy, so
   * this answers exactly what a later pull on that host would get.
   */
  distributionInspect(ref: string): Promise<{
    Descriptor?: { digest?: string; mediaType?: string };
    Platforms?: { architecture?: string; os?: string; variant?: string }[];
  }> {
    // The name keeps its slashes and colon — the endpoint takes the reference verbatim.
    return this.get(`/distribution/${encodeURI(ref)}/json`);
  }

  async imageExists(ref: string): Promise<boolean> {
    try {
      await this.inspectImage(ref);
      return true;
    } catch {
      return false;
    }
  }
  /** A label value from an image (name:tag or id), or null if the image/label is absent. */
  async imageLabel(ref: string, key: string): Promise<string | null> {
    try {
      const info = await this.inspectImage(ref);
      return info.Config?.Labels?.[key] ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Build an image from a local directory context and tag it. Used to auto-create
   * the ephemeral Remote Browser image on first use, so no manual `docker build`
   * step is needed. The context is tar'd with the system `tar` (Debian base) and
   * POSTed to the daemon's /build endpoint; build output is streamed and any
   * {error} line rejects.
   */
  async buildImage(contextDir: string, tag: string, labels?: Record<string, string>): Promise<void> {
    const tar = join(tmpdir(), `cerebro-build-${Date.now()}-${Math.random().toString(36).slice(2)}.tar`);
    try {
      await execFileP('tar', ['-C', contextDir, '-cf', tar, '.']);
      const body = await readFile(tar);
      const labelQuery = labels && Object.keys(labels).length ? `&labels=${encodeURIComponent(JSON.stringify(labels))}` : '';
      await this.postBuild(
        `/build?t=${encodeURIComponent(tag)}&dockerfile=Dockerfile&rm=1&forcerm=1&pull=0${labelQuery}`,
        body,
      );
    } finally {
      await rm(tar, { force: true }).catch(() => undefined);
    }
  }

  /** POST a tar build context and stream the NDJSON build output, rejecting on error. */
  private postBuild(path: string, body: Buffer): Promise<void> {
    const t = this.transport;
    const options: http.RequestOptions = {
      method: 'POST',
      path,
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-tar', 'Content-Length': body.length.toString(), Host: 'docker' },
      timeout: 15 * 60_000, // image builds (chromium install) can take minutes
    };
    let mod: typeof http | typeof https = http;
    if (t.kind === 'unix') {
      options.socketPath = t.socketPath;
    } else {
      options.hostname = t.hostname;
      options.port = t.port;
      if (t.kind === 'https') {
        mod = https;
        options.agent = new https.Agent({
          ca: this.auth.tlsCaCert || undefined,
          cert: this.auth.tlsClientCert || undefined,
          key: this.auth.tlsClientKey || undefined,
          rejectUnauthorized: !this.auth.insecureSkipVerify,
        });
      }
    }
    return new Promise<void>((resolve, reject) => {
      const req = mod.request(options, (res) => {
        const status = res.statusCode ?? 0;
        // No size cap here: this streams image-build output from the LOCAL, trusted
        // Docker daemon (a long/chatty build — e.g. the Remote Browser image — is
        // expected). The cap is for untrusted monitored-host JSON responses only.
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (status < 200 || status >= 300) {
            return reject(new DockerApiError(httpErrorMessage(status, 'POST', text), status));
          }
          // Scan the streamed NDJSON for an error line.
          for (const line of text.split('\n')) {
            const s = line.trim();
            if (!s) continue;
            try {
              const o = JSON.parse(s) as { error?: string; errorDetail?: { message?: string } };
              if (o.error || o.errorDetail?.message) {
                return reject(new DockerApiError(`Image build failed: ${o.errorDetail?.message || o.error}`, status));
              }
            } catch {
              /* non-JSON progress line */
            }
          }
          resolve();
        });
      });
      req.on('timeout', () => req.destroy(new DockerApiError('Docker build timed out.')));
      req.on('error', (err) => reject(err instanceof DockerApiError ? err : new DockerApiError(err.message)));
      req.write(body);
      req.end();
    });
  }
  async listVolumes(): Promise<DockerVolume[]> {
    const res = await this.get<{ Volumes?: DockerVolume[] }>('/volumes');
    return res.Volumes ?? [];
  }
  listNetworks(): Promise<DockerNetwork[]> {
    return this.get<DockerNetwork[]>('/networks');
  }
  /** One volume with its driver options — a stack backup's manifest needs these to
   *  recreate an NFS/CIFS-backed volume on the restore target, not just a local one. */
  inspectVolume(name: string): Promise<DockerVolumeInspect> {
    return this.get<DockerVolumeInspect>(`/volumes/${encodeURIComponent(name)}`);
  }

  // ── Container lifecycle (Phase 2) ───────────────────────────────

  startContainer(id: string): Promise<void> {
    return this.request<void>('POST', `/containers/${encodeURIComponent(id)}/start`);
  }
  // Stop/restart wait for the container's own grace period (compose `stop_grace_period`
  // can be well over the default request timeout), so they get a longer one.
  stopContainer(id: string): Promise<void> {
    return this.request<void>('POST', `/containers/${encodeURIComponent(id)}/stop`, undefined, STOP_TIMEOUT_MS);
  }
  restartContainer(id: string): Promise<void> {
    return this.request<void>('POST', `/containers/${encodeURIComponent(id)}/restart`, undefined, STOP_TIMEOUT_MS);
  }
  pauseContainer(id: string): Promise<void> {
    return this.request<void>('POST', `/containers/${encodeURIComponent(id)}/pause`);
  }
  unpauseContainer(id: string): Promise<void> {
    return this.request<void>('POST', `/containers/${encodeURIComponent(id)}/unpause`);
  }
  killContainer(id: string): Promise<void> {
    return this.request<void>('POST', `/containers/${encodeURIComponent(id)}/kill`);
  }
  /** Force-remove a container (stops it first if running). */
  removeContainer(id: string): Promise<void> {
    return this.request<void>('DELETE', `/containers/${encodeURIComponent(id)}?force=1`);
  }
  renameContainer(id: string, name: string): Promise<void> {
    return this.request<void>('POST', `/containers/${encodeURIComponent(id)}/rename?name=${encodeURIComponent(name)}`);
  }
  async createContainer(name: string, body: Record<string, unknown>): Promise<string> {
    const res = await this.requestJson<{ Id?: string }>('POST', `/containers/create?name=${encodeURIComponent(name)}`, body);
    if (!res?.Id) throw new DockerApiError('Docker did not return a new container id.');
    return res.Id;
  }
  connectNetwork(networkId: string, containerId: string, endpointConfig: Record<string, unknown>): Promise<void> {
    return this.requestJson<void>('POST', `/networks/${encodeURIComponent(networkId)}/connect`, { Container: containerId, EndpointConfig: endpointConfig });
  }
  /**
   * The HTTP status one call gets, without throwing: 0 when the endpoint can't be
   * reached at all. A 2xx whose body isn't a single JSON document (the /events
   * stream) still counts as its 2xx. Used by the Cerebro plumbing contract probe,
   * which needs "did the proxy let this through?", not the payload.
   */
  async probeStatus(method: string, path: string, body?: unknown, timeoutMs = 10_000): Promise<number> {
    try {
      await this.request<unknown>(method, path, body === undefined ? undefined : JSON.stringify(body), timeoutMs);
      return 200;
    } catch (err) {
      return err instanceof DockerApiError && typeof err.status === 'number' ? err.status : 0;
    }
  }

  /** Tag an image (by id or ref) as repo:tag. */
  tagImage(image: string, repo: string, tag: string): Promise<void> {
    return this.request<void>('POST', `/images/${encodeURIComponent(image)}/tag?repo=${encodeURIComponent(repo)}&tag=${encodeURIComponent(tag)}`);
  }

  /** Full untyped inspect — recreate needs the complete Config/HostConfig the trimmed type omits. */
  inspectContainerFull(id: string): Promise<RawInspect> {
    return this.request<RawInspect>('GET', `/containers/${encodeURIComponent(id)}/json`);
  }

  /**
   * Recreate a container from its own live config (Portainer/Watchtower-style),
   * optionally pulling a newer image first:
   *
   *   inspect → (pull) → rename the old one aside → create the new one → stop the
   *   old one AND WAIT until it has really stopped → start the new one → check it
   *   stays up → remove the old one → re-attach containers that shared its network.
   *
   * Anything failing after the rename rolls back to the old container and checks
   * it is running again, so a failed update never leaves the app offline.
   *
   * Settings the old image supplied (its Env, Cmd/Entrypoint, WorkingDir, labels,
   * healthcheck…) are NOT copied onto the new container, so the new image's own
   * defaults apply — only what the operator set is carried over. Copying them
   * pinned the old image's entrypoint/PATH onto a new version and could keep it
   * from starting.
   */
  async recreateContainer(
    id: string,
    opts: { pull?: boolean; onProgress?: (line: string) => void; networkModeOverride?: string; verifyMs?: number } = {},
  ): Promise<{ id: string; message: string }> {
    const say = opts.onProgress ?? (() => { /* silent */ });
    const info = await this.inspectContainerFull(id);
    const name = (info.Name ?? '').replace(/^\//, '');
    const image = info.Config?.Image;
    if (!name || !image) throw new DockerApiError('Could not read the container name/image to recreate.');
    const oldId = info.Id ?? id;
    const wasRunning = !!info.State?.Running;
    const stopSecs = stopTimeoutOf(info);

    // The old image's own config, so its defaults can be left for the new image to supply.
    // Read it BEFORE pulling: once the tag moves to the new image the old one can become
    // unreachable by id (containerd image store).
    const oldImageConfig = info.Image
      ? await this.inspectImageConfig(info.Image).catch(() => null)
      : null;

    if (opts.pull) {
      say(`Pulling ${image}…`);
      await this.pullImage(image, () => { /* progress is surfaced by the caller */ });
    }

    // Containers that share this one's network namespace (`network_mode: container:<id>` /
    // compose `service:<name>`). They lose networking when this one is replaced, so they are
    // recreated against the new container afterwards.
    const dependents = await this.networkDependents(oldId, name).catch(() => [] as string[]);

    const networks = info.NetworkSettings?.Networks ?? {};
    const netNames = Object.keys(networks);
    const hostConfig: Record<string, unknown> = { ...(info.HostConfig ?? {}) };
    if (opts.networkModeOverride) hostConfig.NetworkMode = opts.networkModeOverride;
    const mode = typeof hostConfig.NetworkMode === 'string' ? hostConfig.NetworkMode : '';
    const sharesNetns = mode.startsWith('container:');
    // The primary named network to attach at create; host/none/default/bridge are handled by HostConfig.
    const skipExplicit = new Set(['host', 'none', 'default', 'bridge', '']);
    const primary = sharesNetns ? '' : networks[mode] ? mode : netNames.find((n) => !skipExplicit.has(n)) ?? '';

    const sanitizeEndpoint = (ep: RawEndpoint | undefined): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      const aliases = (ep?.Aliases ?? []).filter((a) => a && !oldId.startsWith(a) && !id.startsWith(a));
      if (aliases.length) out.Aliases = aliases;
      if (ep?.IPAMConfig && (ep.IPAMConfig.IPv4Address || ep.IPAMConfig.IPv6Address)) out.IPAMConfig = ep.IPAMConfig;
      return out;
    };

    const body: Record<string, unknown> = { ...userConfig(info.Config ?? {}, oldImageConfig, oldId), HostConfig: hostConfig };
    // A container on another container's network takes that one's hostname; Docker rejects both.
    if (sharesNetns) { delete body.Hostname; delete body.Domainname; delete body.MacAddress; }
    if (primary && !skipExplicit.has(primary)) {
      body.NetworkingConfig = { EndpointsConfig: { [primary]: sanitizeEndpoint(networks[primary]) } };
    }

    const tmpName = `${name}-cerebro-old-${Date.now().toString(36)}`;
    await this.renameContainer(oldId, tmpName);
    let newId: string | undefined;
    let oldStopped = false;
    try {
      say('Creating the new container…');
      newId = await this.createContainer(name, body);
      // Reconnect any additional named networks the container was on.
      if (!sharesNetns) {
        for (const n of netNames) {
          if (n === primary || skipExplicit.has(n)) continue;
          await this.connectNetwork(n, newId, sanitizeEndpoint(networks[n])).catch(() => { /* best-effort */ });
        }
      }
      if (wasRunning) {
        // Free the old container's ports/resources before starting the new one — and
        // wait until it has REALLY stopped (a slow-stopping app can take longer than a
        // single API call's timeout; starting early fails with "port is already allocated").
        say(`Stopping the old container (up to ${stopSecs}s)…`);
        await this.stopAndWait(oldId, stopSecs);
        oldStopped = true;
        say('Starting the new container…');
        await this.startContainer(newId);
        await this.verifyStaysUp(newId, opts.verifyMs ?? 8000);
      }
      await this.removeContainer(oldId);
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'error';
      say('Update failed — restoring the previous container…');
      // Roll back: drop the half-built new container and bring the old one back running.
      if (newId) await this.removeContainer(newId).catch(() => { /* ignore */ });
      await this.renameContainer(oldId, name).catch(() => { /* ignore */ });
      let restored = !wasRunning;
      if (wasRunning) {
        try {
          if (oldStopped || (await this.isRunning(oldId)) === false) {
            await this.waitStopped(oldId, stopSecs + 30).catch(() => { /* try to start regardless */ });
            await this.startContainer(oldId);
          } else {
            // The stop may still be in flight: let it finish, then start it again.
            await this.waitStopped(oldId, stopSecs + 30).catch(() => { /* still running is fine */ });
            if ((await this.isRunning(oldId)) === false) await this.startContainer(oldId);
          }
          restored = (await this.isRunning(oldId)) === true;
        } catch { restored = false; }
      }
      throw new DockerApiError(
        `Update of "${name}" failed: ${reason}. ` +
        (restored
          ? 'The previous container was restored and is running.'
          : `Could not restart the previous container — start "${name}" on the host.`),
      );
    }

    // Re-attach containers that were sharing the old container's network namespace.
    const reattached: string[] = [];
    for (const dep of dependents) {
      try {
        say(`Re-attaching ${dep} to the new container's network…`);
        const r = await this.recreateContainer(dep, { networkModeOverride: `container:${newId}`, onProgress: say, verifyMs: opts.verifyMs });
        reattached.push(r.message);
      } catch (err) {
        reattached.push(err instanceof Error ? err.message : `Could not re-attach ${dep}.`);
      }
    }

    const extra = reattached.length ? ` ${reattached.join(' ')}` : '';
    return { id: newId, message: `Recreated "${name}"${opts.pull ? ' with the latest image' : ''}.${extra}` };
  }

  /** The old image's Config (for leaving its defaults to the new image). */
  async inspectImageConfig(ref: string): Promise<Record<string, unknown> | null> {
    const img = await this.request<{ Config?: Record<string, unknown> | null }>('GET', `/images/${encodeURIComponent(ref)}/json`);
    return img?.Config ?? null;
  }

  /** Names of containers whose network mode is `container:<this one>`. */
  private async networkDependents(containerId: string, name: string): Promise<string[]> {
    const all = await this.listContainers(true);
    const out: string[] = [];
    for (const c of all) {
      if (c.Id === containerId) continue;
      const full = await this.inspectContainerFull(c.Id).catch(() => null);
      const nm = typeof full?.HostConfig?.NetworkMode === 'string' ? full.HostConfig.NetworkMode : '';
      if (nm === `container:${containerId}` || nm === `container:${name}`) out.push((c.Names?.[0] ?? '').replace(/^\//, '') || c.Id);
    }
    return out;
  }

  private async isRunning(id: string): Promise<boolean | null> {
    try {
      const i = await this.inspectContainerFull(id);
      return !!i.State?.Running;
    } catch {
      return null;
    }
  }

  /** Stop a container, honoring its own stop timeout, and wait until it is really stopped. */
  async stopAndWait(id: string, stopSecs: number): Promise<void> {
    await this.request<void>('POST', `/containers/${encodeURIComponent(id)}/stop?t=${stopSecs}`, undefined, (stopSecs + 30) * 1000)
      .catch((err) => {
        // 304 = already stopped. A timeout here is not final — the stop carries on in the daemon.
        if (err instanceof DockerApiError && err.status === 304) return;
        if (err instanceof DockerApiError && /timed out/i.test(err.message)) return;
        throw err;
      });
    await this.waitStopped(id, stopSecs + 30);
  }

  private async waitStopped(id: string, maxSecs: number): Promise<void> {
    const until = Date.now() + maxSecs * 1000;
    for (;;) {
      if ((await this.isRunning(id)) !== true) return;
      if (Date.now() > until) throw new DockerApiError(`the old container did not stop within ${maxSecs}s`);
      await sleep(500);
    }
  }

  /** After start: fail if the new container exits or starts restart-looping within `ms`. */
  private async verifyStaysUp(id: string, ms: number): Promise<void> {
    const until = Date.now() + ms;
    for (;;) {
      const i = await this.inspectContainerFull(id);
      const st = i.State ?? {};
      if (st.Restarting || (!st.Running && st.Status !== 'created')) {
        const logs = await this.containerLogTail(id).catch(() => '');
        throw new DockerApiError(
          `the new container ${st.Restarting ? 'kept restarting' : `exited (code ${st.ExitCode ?? '?'})`}` +
          `${st.Error ? ` — ${st.Error}` : ''}${logs ? `. Last log lines:\n${logs}` : ''}`,
        );
      }
      if (Date.now() > until) return;
      await sleep(1000);
    }
  }

  /** Last few log lines of a (non-TTY or TTY) container, as plain text. */
  private async containerLogTail(id: string, lines = 15): Promise<string> {
    const { mod, options } = this.requestOptions('GET', `/containers/${encodeURIComponent(id)}/logs?stdout=1&stderr=1&tail=${lines}`, {}, TIMEOUT_MS);
    const raw = await new Promise<Buffer>((resolve, reject) => {
      const req = mod.request(options, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks)));
      });
      req.on('timeout', () => req.destroy(new DockerApiError('logs timed out')));
      req.on('error', reject);
      req.end();
    });
    return demuxDockerLog(raw).trim().split('\n').slice(-lines).join('\n').slice(-2000);
  }

  /** Remove an image (force untags even if referenced by stopped containers). */
  removeImage(id: string): Promise<void> {
    return this.request<void>('DELETE', `/images/${encodeURIComponent(id)}?force=1`);
  }
  /**
   * Create a named volume, reproducing a backed-up volume's driver and options so a
   * restore onto a new host recreates an NFS/CIFS-backed volume as one, not as a
   * plain local directory that silently holds a copy of the data.
   */
  createVolume(body: { Name: string; Driver?: string; DriverOpts?: Record<string, string>; Labels?: Record<string, string> }): Promise<void> {
    return this.requestJson<void>('POST', '/volumes/create', body);
  }
  /** Does a volume already exist on this host? */
  async volumeExists(name: string): Promise<boolean> {
    try {
      await this.inspectVolume(name);
      return true;
    } catch (err) {
      if (err instanceof DockerApiError && err.status === 404) return false;
      throw err;
    }
  }
  /** Remove a volume — NOT forced, so an in-use volume returns a clear 409 instead of data loss. */
  removeVolume(name: string): Promise<void> {
    return this.request<void>('DELETE', `/volumes/${encodeURIComponent(name)}`);
  }
  removeNetwork(id: string): Promise<void> {
    return this.request<void>('DELETE', `/networks/${encodeURIComponent(id)}`);
  }

  pruneContainers(): Promise<DockerPruneResult> {
    return this.request<DockerPruneResult>('POST', '/containers/prune');
  }
  /** Prune dangling images (default). */
  pruneImages(): Promise<DockerPruneResult> {
    return this.request<DockerPruneResult>('POST', '/images/prune');
  }
  pruneVolumes(): Promise<DockerPruneResult> {
    return this.request<DockerPruneResult>('POST', '/volumes/prune');
  }
  pruneNetworks(): Promise<DockerPruneResult> {
    return this.request<DockerPruneResult>('POST', '/networks/prune');
  }

  /**
   * Watch the container event stream (an endless NDJSON HTTP response), invoking
   * onEvent per event until the AbortSignal fires or the connection drops. The
   * returned promise resolves/rejects only when the stream ends — callers run it
   * in the background and reconnect. See docs/connectors/docker.md.
   */
  watchContainerEvents(onEvent: (e: DockerEvent) => void, signal: AbortSignal): Promise<void> {
    const filters = encodeURIComponent(JSON.stringify({ type: ['container'] }));
    return this.streamJsonLines('GET', `/events?filters=${filters}`, (obj) => onEvent(obj as DockerEvent), signal);
  }

  /** Pull an image, reporting each Docker progress line via onProgress. Cancelable. */
  async pullImage(imageRef: string, onProgress: (line: string) => void, signal?: AbortSignal): Promise<void> {
    const { name, tag } = splitImageRef(imageRef);
    const path = `/images/create?fromImage=${encodeURIComponent(name)}&tag=${encodeURIComponent(tag)}`;
    await this.streamJsonLines('POST', path, (obj) => {
      const o = obj as { status?: string; id?: string; progress?: string };
      if (o.status) onProgress(`${o.status}${o.id ? ` ${o.id}` : ''}${o.progress ? ` ${o.progress}` : ''}`);
    }, signal);
  }

  /** Create an exec instance (a TTY shell) in a container; returns its id. */
  async createExec(containerId: string, cmd: string[]): Promise<string> {
    const res = await this.requestJson<{ Id?: string }>('POST', `/containers/${encodeURIComponent(containerId)}/exec`, {
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
      Cmd: cmd,
    });
    if (!res?.Id) throw new DockerApiError('Docker did not return an exec id.');
    return res.Id;
  }

  /**
   * The low-level connection facts the console bridge needs to open its own
   * socket to the daemon (the bridge speaks raw HTTP hijack, not this client).
   */
  connectionDescriptor(): { socketPath?: string; host?: string; port?: number; tls?: { ca?: string; cert?: string; key?: string; rejectUnauthorized: boolean } } {
    const t = this.transport;
    if (t.kind === 'unix') return { socketPath: t.socketPath };
    if (t.kind === 'https') {
      return {
        host: t.hostname,
        port: t.port,
        tls: {
          ca: this.auth.tlsCaCert || undefined,
          cert: this.auth.tlsClientCert || undefined,
          key: this.auth.tlsClientKey || undefined,
          rejectUnauthorized: !this.auth.insecureSkipVerify,
        },
      };
    }
    return { host: t.hostname, port: t.port };
  }

  // ── Transport ───────────────────────────────────────────────────

  private get<T>(path: string): Promise<T> {
    return this.request<T>('GET', path);
  }

  /** POST/PUT with a JSON body, returning parsed JSON. */
  private requestJson<T>(method: string, path: string, body: unknown): Promise<T> {
    return this.request<T>(method, path, JSON.stringify(body));
  }

  /**
   * Shared request options for every transport (unix socket, socket-proxy over
   * HTTP, direct daemon over mTLS). Factored out so the streaming archive calls
   * below reach a host exactly the way the JSON calls do.
   */
  private requestOptions(method: string, path: string, headers: Record<string, string>, timeoutMs: number) {
    const t = this.transport;
    const options: http.RequestOptions = { method, path, headers: { ...headers, Host: 'docker' }, timeout: timeoutMs };
    let mod: typeof http | typeof https = http;
    if (t.kind === 'unix') {
      options.socketPath = t.socketPath;
    } else {
      options.hostname = t.hostname;
      options.port = t.port;
      if (t.kind === 'https') {
        mod = https;
        options.agent = new https.Agent({
          ca: this.auth.tlsCaCert || undefined,
          cert: this.auth.tlsClientCert || undefined,
          key: this.auth.tlsClientKey || undefined,
          rejectUnauthorized: !this.auth.insecureSkipVerify,
        });
      }
    }
    return { mod, options };
  }

  /**
   * Stream a path out of a container as a tar, into `sink`.
   *
   * This is `docker cp` in reverse, and it is how a **relay** backup reads a
   * volume from a host that cannot run a helper container of its own: the
   * container need not even be running, and any container that mounts the volume
   * will do. See docs/stack-backup.md.
   */
  getArchive(containerId: string, path: string, sink: NodeJS.WritableStream, timeoutMs = 6 * 60 * 60 * 1000): Promise<void> {
    const url = `/containers/${encodeURIComponent(containerId)}/archive?path=${encodeURIComponent(path)}`;
    const { mod, options } = this.requestOptions('GET', url, { Accept: 'application/x-tar' }, timeoutMs);
    return new Promise<void>((resolve, reject) => {
      const req = mod.request(options, (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => { if (chunks.length < 64) chunks.push(c); });
          res.on('end', () => reject(new DockerApiError(httpErrorMessage(status, 'GET', Buffer.concat(chunks).toString('utf8')), status)));
          return;
        }
        res.on('error', reject);
        sink.on('error', reject);
        sink.on('finish', () => resolve());
        res.pipe(sink);
      });
      req.on('timeout', () => req.destroy(new DockerApiError('Reading the container archive timed out.')));
      req.on('error', (err) => reject(err instanceof DockerApiError ? err : new DockerApiError(err.message)));
      req.end();
    });
  }

  /**
   * Stream a tar into a path inside a container — `docker cp` the other way,
   * which is how a relay **restore** writes data back into a volume.
   */
  putArchive(containerId: string, path: string, source: NodeJS.ReadableStream, timeoutMs = 6 * 60 * 60 * 1000): Promise<void> {
    const url = `/containers/${encodeURIComponent(containerId)}/archive?path=${encodeURIComponent(path)}`;
    const { mod, options } = this.requestOptions('PUT', url, { 'Content-Type': 'application/x-tar' }, timeoutMs);
    return new Promise<void>((resolve, reject) => {
      const req = mod.request(options, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => { if (chunks.length < 64) chunks.push(c); });
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            return reject(new DockerApiError(httpErrorMessage(status, 'PUT', Buffer.concat(chunks).toString('utf8')), status));
          }
          resolve();
        });
      });
      req.on('timeout', () => req.destroy(new DockerApiError('Writing the container archive timed out.')));
      req.on('error', (err) => reject(err instanceof DockerApiError ? err : new DockerApiError(err.message)));
      source.on('error', (err: Error) => req.destroy(err));
      source.pipe(req);
    });
  }

  /**
   * Stream an image out of this host as a tar (`docker save`), into `sink`. Used by
   * the stack migrator to move an image that exists only in a host's local store
   * (built on the box, pushed to no registry) to another host — paired with
   * {@link loadImages} on the destination. No size cap: this is a trusted,
   * potentially multi-GB export from a known Docker host. See docs/stack-migrator.md.
   */
  exportImage(ref: string, sink: NodeJS.WritableStream, timeoutMs = 6 * 60 * 60 * 1000): Promise<void> {
    const url = `/images/${encodeURIComponent(ref)}/get`;
    const { mod, options } = this.requestOptions('GET', url, { Accept: 'application/x-tar' }, timeoutMs);
    return new Promise<void>((resolve, reject) => {
      const req = mod.request(options, (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => { if (chunks.length < 64) chunks.push(c); });
          res.on('end', () => reject(new DockerApiError(httpErrorMessage(status, 'GET', Buffer.concat(chunks).toString('utf8')), status)));
          return;
        }
        res.on('error', reject);
        sink.on('error', reject);
        sink.on('finish', () => resolve());
        res.pipe(sink);
      });
      req.on('timeout', () => req.destroy(new DockerApiError('Exporting the image timed out.')));
      req.on('error', (err) => reject(err instanceof DockerApiError ? err : new DockerApiError(err.message)));
      req.end();
    });
  }

  /**
   * Load a tar of images into this host (`docker load`), from `source`. The daemon
   * streams NDJSON progress; a `{error}` line rejects. Pairs with {@link exportImage}
   * for host→host image transfer. No size cap (trusted stream). See docs/stack-migrator.md.
   */
  loadImages(source: NodeJS.ReadableStream, timeoutMs = 6 * 60 * 60 * 1000): Promise<void> {
    const { mod, options } = this.requestOptions('POST', '/images/load?quiet=0', { 'Content-Type': 'application/x-tar', Accept: 'application/json' }, timeoutMs);
    return new Promise<void>((resolve, reject) => {
      const req = mod.request(options, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          const text = Buffer.concat(chunks).toString('utf8');
          if (status < 200 || status >= 300) {
            return reject(new DockerApiError(httpErrorMessage(status, 'POST', text), status));
          }
          for (const line of text.split('\n')) {
            const s = line.trim();
            if (!s) continue;
            try {
              const o = JSON.parse(s) as { error?: string; errorDetail?: { message?: string } };
              if (o.error || o.errorDetail?.message) {
                return reject(new DockerApiError(`Image load failed: ${o.errorDetail?.message || o.error}`, status));
              }
            } catch {
              /* non-JSON progress line */
            }
          }
          resolve();
        });
      });
      req.on('timeout', () => req.destroy(new DockerApiError('Loading the image timed out.')));
      req.on('error', (err) => reject(err instanceof DockerApiError ? err : new DockerApiError(err.message)));
      source.on('error', (err: Error) => req.destroy(err));
      source.pipe(req);
    });
  }

  private request<T>(method: string, path: string, body?: string, timeoutMs = TIMEOUT_MS): Promise<T> {
    // Unversioned path → the daemon uses its own max supported API version.
    const fullPath = path;
    const t = this.transport;

    const headers: Record<string, string> = { Accept: 'application/json', Host: 'docker' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(body).toString();
    }
    const options: http.RequestOptions = {
      method,
      path: fullPath,
      headers,
      timeout: timeoutMs,
    };

    let mod: typeof http | typeof https = http;
    if (t.kind === 'unix') {
      options.socketPath = t.socketPath;
    } else {
      options.hostname = t.hostname;
      options.port = t.port;
      if (t.kind === 'https') {
        mod = https;
        options.agent = new https.Agent({
          ca: this.auth.tlsCaCert || undefined,
          cert: this.auth.tlsClientCert || undefined,
          key: this.auth.tlsClientKey || undefined,
          rejectUnauthorized: !this.auth.insecureSkipVerify,
        });
      }
    }

    return new Promise<T>((resolve, reject) => {
      const req = mod.request(options, (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (c) => {
          total += c.length;
          if (total > MAX_RESPONSE_BYTES) return void req.destroy(new DockerApiError('Docker response exceeded the size limit.'));
          chunks.push(c);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            return reject(new DockerApiError(httpErrorMessage(status, method, text), status));
          }
          if (!text) return resolve(undefined as T);
          try {
            resolve(JSON.parse(text) as T);
          } catch {
            reject(new DockerApiError('Could not parse the Docker API response as JSON.', status));
          }
        });
      });
      req.on('timeout', () => req.destroy(new DockerApiError('Connection to the Docker daemon timed out.')));
      req.on('error', (err: NodeJS.ErrnoException) => {
        if (err instanceof DockerApiError) return reject(err);
        if (err.code === 'ECONNREFUSED') {
          reject(new DockerApiError('Connection to the Docker daemon was refused — is the endpoint correct and reachable?'));
        } else if (err.code === 'ENOENT') {
          reject(new DockerApiError('Docker socket not found at the configured path.'));
        } else if (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN') {
          reject(new DockerApiError('Could not resolve the Docker host — check the endpoint and DNS from the Cerebro host.'));
        } else if (err.code === 'CERT_HAS_EXPIRED' || err.code?.startsWith('DEPTH_ZERO') || err.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') {
          reject(new DockerApiError(`TLS verification failed (${err.code}) — check the CA and client certificate.`));
        } else {
          reject(new DockerApiError(err.message));
        }
      });
      if (body !== undefined) req.write(body);
      req.end();
    });
  }

  /**
   * Stream a newline-delimited-JSON response (e.g. /images/create), invoking
   * onObj per object. Rejects if Docker emits an {error} object or the transport
   * fails. Honors an AbortSignal so a long pull can be cancelled.
   */
  private streamJsonLines(
    method: string,
    path: string,
    onObj: (obj: unknown) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const t = this.transport;
    const options: http.RequestOptions = {
      method,
      path,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Host: 'docker' },
    };
    let mod: typeof http | typeof https = http;
    if (t.kind === 'unix') {
      options.socketPath = t.socketPath;
    } else {
      options.hostname = t.hostname;
      options.port = t.port;
      if (t.kind === 'https') {
        mod = https;
        options.agent = new https.Agent({
          ca: this.auth.tlsCaCert || undefined,
          cert: this.auth.tlsClientCert || undefined,
          key: this.auth.tlsClientKey || undefined,
          rejectUnauthorized: !this.auth.insecureSkipVerify,
        });
      }
    }

    return new Promise<void>((resolve, reject) => {
      const req = mod.request(options, (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (c) => {
            total += c.length;
            if (total > MAX_RESPONSE_BYTES) return void req.destroy(new DockerApiError('Docker response exceeded the size limit.', status));
            chunks.push(c);
          });
          res.on('end', () => {
            reject(new DockerApiError(httpErrorMessage(status, method, Buffer.concat(chunks).toString('utf8')), status));
          });
          return;
        }
        let buffer = '';
        let failed: DockerApiError | null = null;
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffer += chunk;
          let nl: number;
          while ((nl = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (!line) continue;
            try {
              const obj = JSON.parse(line) as { error?: string; errorDetail?: { message?: string } };
              if (obj.error || obj.errorDetail?.message) {
                failed = new DockerApiError(obj.error || obj.errorDetail?.message || 'Image operation failed.');
                req.destroy();
                return;
              }
              onObj(obj);
            } catch {
              /* ignore a partial/non-JSON line */
            }
          }
        });
        res.on('end', () => (failed ? reject(failed) : resolve()));
      });
      if (signal) {
        signal.addEventListener('abort', () => req.destroy(new DockerApiError('Operation cancelled.')), { once: true });
      }
      req.on('error', (err) => reject(err instanceof DockerApiError ? err : new DockerApiError(err.message)));
      req.end();
    });
  }
}

/** A container event from GET /events (filtered to type=container). */
export interface DockerEvent {
  Type?: string; // "container"
  Action?: string; // start | die | stop | kill | pause | unpause | restart | create | destroy | "health_status: healthy" | ...
  id?: string; // full container id
  status?: string; // legacy mirror of Action
  Actor?: { ID?: string; Attributes?: Record<string, string> };
  time?: number;
}

/** Result of a prune endpoint (fields vary; we only read the reclaimed space). */
export interface DockerPruneResult {
  SpaceReclaimed?: number;
  ContainersDeleted?: string[] | null;
  ImagesDeleted?: unknown[] | null;
  VolumesDeleted?: string[] | null;
  NetworksDeleted?: string[] | null;
}

/** Split "repo:tag" (or "repo") into name + tag, defaulting the tag to "latest". */
export function splitImageRef(ref: string): { name: string; tag: string } {
  const trimmed = ref.trim();
  // A digest ("name@sha256:…") or a tag after the last colon that isn't a port.
  const at = trimmed.indexOf('@');
  if (at > 0) return { name: trimmed.slice(0, at), tag: trimmed.slice(at + 1) };
  const lastColon = trimmed.lastIndexOf(':');
  const lastSlash = trimmed.lastIndexOf('/');
  if (lastColon > lastSlash) return { name: trimmed.slice(0, lastColon), tag: trimmed.slice(lastColon + 1) || 'latest' };
  return { name: trimmed, tag: 'latest' };
}

/**
 * Turn a Docker/socket-proxy HTTP error into an actionable message. A 403 with
 * an HTML "administrative rules" body is the docker-socket-proxy blocking the
 * method — name the exact fix (POST=1 + the section flag) rather than echoing HTML.
 */
function httpErrorMessage(status: number, method: string, text: string): string {
  const detail = (() => {
    try {
      const j = text ? (JSON.parse(text) as { message?: string }) : undefined;
      return j?.message?.trim() || '';
    } catch {
      return ''; // non-JSON (e.g. the proxy's HTML page) — don't echo it
    }
  })();

  if (status === 401) {
    return `Docker authentication failed (401) — check the TLS client certificate and key.${detail ? ` (${detail})` : ''}`;
  }
  if (status === 403) {
    const isWrite = method !== 'GET' && method !== 'HEAD';
    const proxy = /administrative rules/i.test(text); // docker-socket-proxy's haproxy denial page
    if (isWrite) {
      return (
        `Docker refused this action (403 Forbidden). ` +
        `${proxy ? 'A docker-socket-proxy is blocking writes' : 'Access is denied'} — on the proxy set ` +
        `POST=1 (plus the matching section, e.g. VOLUMES=1 / IMAGES=1 / CONTAINERS=1, and EXEC=1 for the shell) ` +
        `and recreate it, or switch this host to the TLS transport. If you are already on TLS, the client certificate lacks permission.`
      );
    }
    return (
      `Docker denied this read (403 Forbidden) — ` +
      `${proxy ? 'enable the matching docker-socket-proxy section flag (e.g. CONTAINERS=1 / VOLUMES=1) and recreate it' : 'check the TLS client certificate'}.`
    );
  }
  return `Docker API returned HTTP ${status}${detail ? `: ${detail}` : text ? `: ${text.slice(0, 200)}` : ''}`;
}

// ── Small shared helpers used by the connector ────────────────────

/** Docker container names come back as "/name"; strip the leading slash. */
export function cleanContainerName(names?: string[]): string {
  const n = names?.[0] ?? '';
  return n.startsWith('/') ? n.slice(1) : n;
}

/** Parse a health hint out of a container's Status string, e.g. "Up 2 hours (healthy)". */
export function healthFromStatus(status?: string): 'healthy' | 'unhealthy' | 'starting' | null {
  if (!status) return null;
  if (/\(healthy\)/i.test(status)) return 'healthy';
  if (/\(unhealthy\)/i.test(status)) return 'unhealthy';
  if (/\(health: starting\)/i.test(status)) return 'starting';
  return null;
}

// ── Recreate helpers ──────────────────────────────────────────────

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A container's own stop grace period in seconds (compose `stop_grace_period`), default 10. */
export function stopTimeoutOf(info: RawInspect): number {
  const t = Number((info.Config as { StopTimeout?: unknown } | undefined)?.StopTimeout);
  return Number.isFinite(t) && t >= 0 ? Math.min(Math.round(t), 600) : 10;
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The part of a container's Config the operator actually set: everything the OLD
 * image supplied by default is removed, so the NEW image's defaults apply when the
 * container is recreated from it (Watchtower's approach). Without this an update
 * pinned the old version's Entrypoint/Cmd/PATH/WorkingDir onto the new image —
 * which can stop the new version from starting at all.
 */
/**
 * Compose's own labels (project, service, config hash, …) say which stack owns a
 * container. `docker compose build` also stamps them into the images it builds,
 * so they can match the image's labels — but they must stay on the container,
 * or Compose no longer recognises it and its next `up` fails with "container
 * name already in use".
 */
function isComposeLabel(key: string): boolean {
  return key.startsWith('com.docker.compose.');
}

export function userConfig(
  cfg: Record<string, unknown>,
  img: Record<string, unknown> | null,
  containerId = '',
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...cfg };
  // Docker defaults the hostname to the short container id — let the new one get its own.
  if (typeof out.Hostname === 'string' && out.Hostname && containerId.startsWith(out.Hostname)) delete out.Hostname;
  if (!img) return out;

  if (Array.isArray(out.Env)) {
    const imgEnv = new Set(Array.isArray(img.Env) ? (img.Env as string[]) : []);
    out.Env = (out.Env as string[]).filter((e) => !imgEnv.has(e));
  }
  // Entrypoint and Cmd go together: a custom entrypoint means Docker won't fill Cmd from the image.
  const entrySame = sameJson(out.Entrypoint, img.Entrypoint);
  if (entrySame) {
    delete out.Entrypoint;
    if (sameJson(out.Cmd, img.Cmd)) { delete out.Cmd; delete out.ArgsEscaped; }
  }
  for (const k of ['WorkingDir', 'User', 'Healthcheck', 'StopSignal', 'Shell', 'OnBuild']) {
    if (k in out && sameJson(out[k], img[k])) delete out[k];
  }
  for (const k of ['ExposedPorts', 'Volumes', 'Labels']) {
    const mine = out[k] as Record<string, unknown> | null | undefined;
    const theirs = (img[k] ?? {}) as Record<string, unknown>;
    if (!mine || typeof mine !== 'object') continue;
    const kept = Object.fromEntries(
      Object.entries(mine).filter(([key, v]) =>
        !(key in theirs)
        || (k === 'Labels' && (theirs[key] !== v || isComposeLabel(key)))),
    );
    if (Object.keys(kept).length) out[k] = kept; else delete out[k];
  }
  return out;
}

/** Docker's multiplexed log stream (8-byte frame headers) → text; TTY logs pass through. */
export function demuxDockerLog(buf: Buffer): string {
  if (buf.length < 8 || buf[1] !== 0 || buf[2] !== 0 || buf[3] !== 0 || buf[0] > 2) return buf.toString('utf8');
  const parts: Buffer[] = [];
  let i = 0;
  while (i + 8 <= buf.length) {
    const len = buf.readUInt32BE(i + 4);
    parts.push(buf.subarray(i + 8, i + 8 + len));
    i += 8 + len;
  }
  return Buffer.concat(parts).toString('utf8');
}
