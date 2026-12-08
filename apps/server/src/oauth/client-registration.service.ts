import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { lookup as dnsLookup, type LookupAddress, type LookupAllOptions } from 'dns';
import * as http from 'http';
import * as https from 'https';
import { isIP } from 'net';
import type { OAuthClient } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { RateLimiter } from '../common/rate-limiter';
import { OAuthFlowError } from './oauth-flow.service';

/** Metadata documents are re-read after this long. */
const CIMD_REFRESH_MS = 24 * 60 * 60 * 1000;
const CIMD_TIMEOUT_MS = 5_000;
const CIMD_MAX_BYTES = 64 * 1024;
/** Self-registrations per source address per hour. */
const REGISTER_RATE = new RateLimiter(10, 60 * 60 * 1000);
/** Refuse new self-registrations once this many are waiting for approval. */
const MAX_PENDING = 100;

/** RFC 7591 registration request (the fields Cerebro uses). */
export interface DcrRequest {
  redirect_uris?: unknown;
  client_name?: unknown;
  token_endpoint_auth_method?: unknown;
  logo_uri?: unknown;
  client_uri?: unknown;
}

/**
 * Lets MCP clients register themselves, so Claude, ChatGPT, Gemini and the rest can sign in
 * to Cerebro without anyone copying a client id around (docs/mcp-gateway.md, "Signing in").
 *
 * - Client ID Metadata Documents: the client's `client_id` is an HTTPS URL; Cerebro fetches
 *   that document and creates (or refreshes) the client from it.
 * - Dynamic Client Registration (RFC 7591): `POST /oauth/register`.
 *
 * Either way a new client starts `pending`: it can't sign anyone in until an admin approves it
 * on the consent screen (or in the gateway's Callers tab). Clients whose metadata URL is on a
 * host listed in OAUTH_TRUSTED_CLIENT_DOMAINS are approved on first sight.
 */
@Injectable()
export class ClientRegistrationService {
  private readonly logger = new Logger(ClientRegistrationService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** A client_id that is a metadata document URL (CIMD) rather than an id Cerebro issued. */
  isMetadataUrl(clientId: string | undefined): boolean {
    if (!clientId) return false;
    try {
      const u = new URL(clientId);
      return u.protocol === 'https:' || (u.protocol === 'http:' && allowHttpForTests());
    } catch {
      return false;
    }
  }

  /**
   * For a CIMD client_id: the client row, fetched or refreshed from its metadata document.
   * Returns null when the client_id is not a URL. Throws OAuthFlowError (not redirectable) when
   * the document can't be used.
   */
  async ensureMetadataClient(clientId: string, ip?: string): Promise<OAuthClient | null> {
    if (!this.isMetadataUrl(clientId)) return null;
    const existing = await this.prisma.oAuthClient.findUnique({ where: { clientId } });
    const fresh = existing?.metadataFetchedAt && Date.now() - existing.metadataFetchedAt.getTime() < CIMD_REFRESH_MS;
    if (existing && fresh) return existing;

    let doc: CimdDoc;
    try {
      doc = await this.fetchMetadata(clientId);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Client metadata document ${clientId} unusable: ${why}`);
      if (existing) return existing; // keep working on the last good copy
      throw new OAuthFlowError('invalid_client', `Could not use the client's metadata document: ${why}`, false);
    }

    const data = {
      name: doc.name,
      redirectUris: doc.redirectUris,
      logoUri: doc.logoUri,
      clientUri: doc.clientUri,
      metadataUrl: clientId,
      metadataFetchedAt: new Date(),
    };
    if (existing) return this.prisma.oAuthClient.update({ where: { id: existing.id }, data });

    if (!(await this.roomForPending())) throw new OAuthFlowError('temporarily_unavailable', 'Too many clients are waiting for approval.', false);
    const trusted = trustedHost(new URL(clientId).hostname);
    const row = await this.prisma.oAuthClient.create({
      data: {
        ...data,
        clientId,
        type: 'public',
        source: 'cimd',
        status: trusted ? 'active' : 'pending',
        registeredFromIp: ip ?? null,
        ...(trusted ? { approvedAt: new Date(), approvedBy: 'trusted domain' } : {}),
      },
    });
    this.logger.log(`New ${row.status} client from metadata document: ${row.name} (${clientId}).`);
    return row;
  }

  /** RFC 7591 dynamic registration. Returns the registration response body. */
  async register(body: DcrRequest, ip?: string): Promise<Record<string, unknown>> {
    const retryAfter = REGISTER_RATE.hit(`ip:${ip ?? 'unknown'}`);
    if (retryAfter !== null) throw new RegistrationError('invalid_client_metadata', `Too many registrations from this address; retry in ${retryAfter}s.`, 429);
    if (!(await this.roomForPending())) throw new RegistrationError('invalid_client_metadata', 'Too many clients are waiting for approval.', 503);

    const redirectUris = cleanRedirectUris(body.redirect_uris);
    if (!redirectUris) throw new RegistrationError('invalid_redirect_uri', 'redirect_uris must list one or more https URLs (or http loopback URLs).');
    const name = typeof body.client_name === 'string' && body.client_name.trim() ? body.client_name.trim().slice(0, 100) : 'Unnamed MCP client';
    const method = typeof body.token_endpoint_auth_method === 'string' ? body.token_endpoint_auth_method : 'none';
    if (!['none', 'client_secret_post', 'client_secret_basic'].includes(method)) {
      throw new RegistrationError('invalid_client_metadata', 'token_endpoint_auth_method must be none, client_secret_post or client_secret_basic.');
    }
    const confidential = method !== 'none';
    const clientSecret = confidential ? `ocs_${randomBytes(24).toString('base64url')}` : undefined;
    const clientId = `oc_${randomBytes(12).toString('hex')}`;
    const row = await this.prisma.oAuthClient.create({
      data: {
        clientId,
        name,
        type: confidential ? 'confidential' : 'public',
        clientSecretHash: clientSecret ? createHash('sha256').update(clientSecret).digest('hex') : null,
        redirectUris,
        source: 'dcr',
        status: 'pending',
        logoUri: httpsOrNull(body.logo_uri),
        clientUri: httpsOrNull(body.client_uri),
        registeredFromIp: ip ?? null,
      },
    });
    this.logger.log(`New pending client registered: ${name} (${clientId}) from ${ip ?? 'unknown'}.`);
    return {
      client_id: row.clientId,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: Math.floor(row.createdAt.getTime() / 1000),
      client_name: row.name,
      redirect_uris: row.redirectUris,
      token_endpoint_auth_method: method,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    };
  }

  private async roomForPending(): Promise<boolean> {
    return (await this.prisma.oAuthClient.count({ where: { status: 'pending' } })) < MAX_PENDING;
  }

  private async fetchMetadata(url: string): Promise<CimdDoc> {
    const u = new URL(url);
    if (u.hash || u.username || u.password) throw new Error('the client_id URL may not carry a fragment or credentials');
    const target = metadataFetchUrl(u);
    const text = await fetchPublic(target, CIMD_TIMEOUT_MS, CIMD_MAX_BYTES);
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new Error('not JSON');
    }
    if (!json || typeof json !== 'object') throw new Error('not a JSON object');
    if (json.client_id !== url) throw new Error('its client_id does not match the URL it was fetched from');
    const method = json.token_endpoint_auth_method ?? 'none';
    if (method !== 'none') throw new Error(`token_endpoint_auth_method "${String(method)}" is not supported (only none)`);
    const redirectUris = cleanRedirectUris(json.redirect_uris);
    if (!redirectUris) throw new Error('redirect_uris must list one or more https URLs (or http loopback URLs)');
    const name = typeof json.client_name === 'string' && json.client_name.trim() ? json.client_name.trim().slice(0, 100) : u.hostname;
    return { name, redirectUris, logoUri: httpsOrNull(json.logo_uri), clientUri: httpsOrNull(json.client_uri) };
  }
}

/** An error at the registration endpoint, reported as RFC 7591 JSON. */
export class RegistrationError extends Error {
  constructor(
    readonly code: string,
    readonly description: string,
    readonly status = 400,
  ) {
    super(description);
  }
}

interface CimdDoc {
  name: string;
  redirectUris: string[];
  logoUri: string | null;
  clientUri: string | null;
}

/** Test-only switch: allow http and private addresses for metadata documents. */
/**
 * Hosts whose client metadata documents Cerebro will fetch: OAUTH_CIMD_HOSTS (comma-separated
 * `host` or `host:port`, exact match), default claude.ai. Apps on other hosts register through
 * POST /oauth/register instead.
 */
export function cimdHosts(): string[] {
  const raw = process.env.OAUTH_CIMD_HOSTS ?? 'claude.ai';
  return raw.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
}

/**
 * The URL actually fetched for a client_id URL. Its host comes from the allowlist, not from the
 * caller, so a client cannot point the fetch at any other machine; only the path and query
 * are carried over. https only (http just for local tests).
 */
function metadataFetchUrl(u: URL): URL {
  const host = cimdHosts().find((h) => h === u.host.toLowerCase());
  if (!host) throw new Error(`metadata documents from ${u.host} are not accepted here (OAUTH_CIMD_HOSTS); the app can register instead`);
  const scheme = u.protocol === 'http:' && allowHttpForTests() ? 'http' : 'https';
  if (scheme === 'https' && u.protocol !== 'https:') throw new Error('the client_id URL must use https');
  const target = new URL(`${scheme}://${host}/`);
  target.pathname = u.pathname;
  target.search = u.search;
  return target;
}

function allowHttpForTests(): boolean {
  return process.env.OAUTH_CIMD_ALLOW_PRIVATE === '1';
}

function trustedHost(host: string): boolean {
  const list = (process.env.OAUTH_TRUSTED_CLIENT_DOMAINS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const h = host.toLowerCase();
  return list.some((d) => h === d || h.endsWith(`.${d}`));
}

function httpsOrNull(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  try {
    return new URL(v).protocol === 'https:' ? v.slice(0, 500) : null;
  } catch {
    return null;
  }
}

/** https redirect URIs, or http on a loopback host (native apps, RFC 8252). Null when none valid. */
function cleanRedirectUris(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length === 0 || v.length > 10) return null;
  const out: string[] = [];
  for (const raw of v) {
    if (typeof raw !== 'string') return null;
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      return null;
    }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    if (u.hash) return null;
    if (u.protocol === 'https:' || (u.protocol === 'http:' && loopback)) out.push(raw);
    else return null;
  }
  return out;
}

/** Refuse metadata URLs that resolve to private, loopback or link-local addresses (SSRF). */
/**
 * GETs a client metadata document from a public address. The address check runs inside the
 * connection's own DNS lookup, so the address that is checked is the one connected to (no gap
 * for DNS rebinding). Redirects are refused; the body is capped and the whole call times out.
 */
function fetchPublic(u: URL, timeoutMs: number, maxBytes: number): Promise<string> {
  const lookup = (host: string, opts: LookupAllOptions | number, cb: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void) => {
    const o: LookupAllOptions = typeof opts === 'object' ? { ...opts, all: true } : { all: true };
    dnsLookup(host, o, (err, addrs: LookupAddress[]) => {
      if (err) return cb(err, []);
      if (!addrs.length) return cb(new Error('the host does not resolve'), []);
      if (!allowHttpForTests() && addrs.some((a) => isPrivateAddress(a.address))) return cb(new Error('the host resolves to a private address'), []);
      if (typeof opts === 'object' && opts.all) return cb(null, addrs);
      cb(null, addrs[0].address, addrs[0].family);
    });
  };
  const literal = u.hostname.replace(/^\[|\]$/g, '');
  if (isIP(literal) && isPrivateAddress(literal) && !allowHttpForTests()) return Promise.reject(new Error('the host is a private address'));
  const mod = u.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.get(u, { headers: { accept: 'application/json' }, lookup: lookup as never, timeout: timeoutMs }, (res) => {
      if ((res.statusCode ?? 0) >= 300) {
        res.resume();
        return reject(new Error(res.statusCode! < 400 ? 'redirects are not followed' : `HTTP ${res.statusCode}`));
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > maxBytes) {
          req.destroy(new Error(`larger than ${maxBytes} bytes`));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    });
    const timer = setTimeout(() => req.destroy(new Error('timed out')), timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
  });
}

export function isPrivateAddress(ip: string): boolean {
  if (ip.includes(':')) {
    const v = ip.toLowerCase();
    if (v === '::1' || v === '::') return true;
    if (v.startsWith('fe80') || v.startsWith('fc') || v.startsWith('fd')) return true;
    const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    return mapped ? isPrivateAddress(mapped[1]) : false;
  }
  const [a, b] = ip.split('.').map(Number);
  return (
    a === 10 || a === 127 || a === 0 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a >= 224
  );
}

