import { createHash, randomBytes } from 'crypto';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';

/**
 * What Cerebro keeps per OAuth target, as one JSON secret in the vault (`mcp.<id>.oauth`):
 * the tokens, a client the server registered for Cerebro (when no client id was entered), the
 * PKCE verifier of a sign-in in progress, and who signed in.
 */
export interface UpstreamOAuthState {
  tokens?: OAuthTokens;
  /** ISO: when `tokens` were saved (expiry = this + expires_in). */
  tokensAt?: string;
  client?: OAuthClientInformationMixed;
  verifier?: string;
  /** The callback URL the sign-in used; refreshes and re-registration reuse it. */
  redirectUrl?: string;
  signedInBy?: string;
  signedInAt?: string;
  /** Set when a stored sign-in stopped working on its own (the server refused to renew it). */
  lostAt?: string;
  lostReason?: string;
}

export interface UpstreamOAuthStore {
  load(): Promise<UpstreamOAuthState>;
  save(state: UpstreamOAuthState): Promise<void>;
}

/** Raised when a target needs someone to sign in from the target panel first. */
export class SignInNeededError extends Error {}

export interface UpstreamOAuthOptions {
  mode: 'client' | 'user';
  targetName: string;
  store: UpstreamOAuthStore;
  /** Entered on the target; when absent (user mode) the server registers Cerebro itself. */
  clientId?: string | null;
  clientSecret?: string | null;
  scopes?: string | null;
  /** User mode, interactive sign-in only: the callback URL and the state to send. */
  redirectUrl?: string;
  state?: string;
  /** User mode, interactive sign-in only: receives the URL to send the browser to. */
  onRedirect?: (url: URL) => void;
  /** Identifies the target across providers (refreshes are one at a time per key). */
  key?: string;
}

// ── One renewal at a time per target ───────────────────────────────
//
// Every session to a target (the shared one that serves calls, each background health check,
// a tool refresh) has its own provider. Servers that rotate refresh tokens accept each one once,
// so two sessions renewing with the same refresh token used to end with the loser getting
// `invalid_grant`, after which the SDK wiped the stored sign-in, the winner's fresh tokens
// included. `guardTokenRefresh` makes renewals take turns per target and answers a renewal that
// carries an already-replaced refresh token with the tokens that replaced it.

const refreshLocks = new Map<string, Promise<unknown>>();
/** Hashes of access tokens the guard saved, so a late `saveTokens` of them is not a rollback. */
const guardSaved = new Map<string, string[]>();

async function oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = refreshLocks.get(key) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  refreshLocks.set(key, tail);
  try {
    return await run;
  } finally {
    if (refreshLocks.get(key) === tail) refreshLocks.delete(key);
  }
}

function tokenHash(t: string): string {
  return createHash('sha256').update(t).digest('hex').slice(0, 32);
}

function rememberSaved(key: string, accessToken: string) {
  const list = (guardSaved.get(key) ?? []).filter((h) => h !== tokenHash(accessToken));
  list.push(tokenHash(accessToken));
  guardSaved.set(key, list.slice(-8));
}

function formOf(body: unknown): URLSearchParams | null {
  if (body instanceof URLSearchParams) return body;
  if (typeof body === 'string' && body.includes('grant_type=')) return new URLSearchParams(body);
  return null;
}

/**
 * Wraps the fetch an OAuth target's transport uses: refresh-token requests to the server's
 * token endpoint run one at a time per target, a stale one is answered from the vault, and a
 * successful one is saved before the next may start. Every other request passes straight through.
 */
export function guardTokenRefresh(key: string, store: UpstreamOAuthStore, base: typeof fetch = fetch): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const form = formOf(init?.body);
    if (!form || form.get('grant_type') !== 'refresh_token') return base(input, init);
    const used = form.get('refresh_token');
    return oneAtATime(key, async () => {
      const st = await store.load();
      const held = st.tokens;
      if (held?.access_token && held.refresh_token && held.refresh_token !== used) {
        // Another session renewed first: hand back what it got instead of spending a used token.
        const { issuer: _issuer, ...rest } = held as OAuthTokens & { issuer?: string };
        const left = held.expires_in && st.tokensAt
          ? Math.max(1, Math.floor((new Date(st.tokensAt).getTime() + held.expires_in * 1000 - Date.now()) / 1000))
          : held.expires_in;
        rememberSaved(key, held.access_token);
        return new Response(JSON.stringify({ ...rest, ...(left ? { expires_in: left } : {}) }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const res = await base(input, init);
      if (res.ok) {
        const body = (await res.clone().json().catch(() => null)) as OAuthTokens | null;
        if (body?.access_token) {
          const now = await store.load();
          const refresh = body.refresh_token ?? used ?? undefined;
          const issuer = (now.tokens as { issuer?: string } | undefined)?.issuer;
          now.tokens = { ...body, ...(refresh ? { refresh_token: refresh } : {}), ...(issuer ? { issuer } : {}) } as OAuthTokens;
          now.tokensAt = new Date().toISOString();
          delete now.lostAt;
          delete now.lostReason;
          await store.save(now);
          rememberSaved(key, body.access_token);
        }
      }
      return res;
    });
  }) as typeof fetch;
}

/**
 * The MCP SDK's OAuth hooks backed by the vault (docs/mcp-gateway.md, "Upstream OAuth"). The
 * SDK does the protocol: protected-resource and authorization-server discovery, dynamic client
 * registration, PKCE, the RFC 8707 resource, token refresh on a 401. 'client' mode uses the
 * client-credentials grant; 'user' mode uses a token someone got by signing in once, and in the
 * background (no `onRedirect`) refuses to start a new sign-in.
 */
export class UpstreamOAuthProvider implements OAuthClientProvider {
  private cached: UpstreamOAuthState | null = null;
  /** The refresh token this provider last handed the SDK (what a refusal would be about). */
  private lastRefresh: string | undefined;
  prepareTokenRequest?: (scope?: string) => URLSearchParams;

  constructor(private readonly o: UpstreamOAuthOptions) {
    if (o.mode === 'client') {
      this.prepareTokenRequest = (scope?: string) => {
        const p = new URLSearchParams({ grant_type: 'client_credentials' });
        const s = scope ?? o.scopes ?? undefined;
        if (s) p.set('scope', s);
        return p;
      };
    }
  }

  /** Always read from the vault: another session to this target may have renewed the tokens. */
  private async current(): Promise<UpstreamOAuthState> {
    this.cached = await this.o.store.load();
    return this.cached;
  }

  private async update(fn: (s: UpstreamOAuthState) => void): Promise<void> {
    const s = { ...(await this.o.store.load()) };
    fn(s);
    this.cached = s;
    await this.o.store.save(s);
  }

  get redirectUrl(): string | undefined {
    if (this.o.mode !== 'user') return undefined;
    return this.o.redirectUrl ?? this.cached?.redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    const user = this.o.mode === 'user';
    const redirect = this.redirectUrl;
    return {
      client_name: 'Cerebro MCP Gateway',
      redirect_uris: user && redirect ? [redirect] : [],
      grant_types: user ? ['authorization_code', 'refresh_token'] : ['client_credentials'],
      response_types: user ? ['code'] : [],
      token_endpoint_auth_method: this.o.clientSecret ? 'client_secret_post' : 'none',
      ...(this.o.scopes ? { scope: this.o.scopes } : {}),
    };
  }

  /** The OAuth `state` sent with an authorization request. */
  async state(): Promise<string> {
    return this.o.state ?? randomBytes(16).toString('base64url');
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    if (this.o.clientId) {
      return { client_id: this.o.clientId, ...(this.o.clientSecret ? { client_secret: this.o.clientSecret } : {}) };
    }
    // Load first so `redirectUrl` (kept from the sign-in) is known for a re-registration.
    return (await this.current()).client;
  }

  async saveClientInformation(info: OAuthClientInformationMixed): Promise<void> {
    if (this.o.clientId) return; // entered by hand; nothing to keep
    await this.update((s) => { s.client = info; });
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    const t = (await this.current()).tokens;
    this.lastRefresh = t?.refresh_token;
    return t;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    const key = this.o.key;
    if (key && tokens.access_token && guardSaved.get(key)?.includes(tokenHash(tokens.access_token))) {
      // The refresh guard already saved these; writing them again could undo a newer renewal.
      await this.update((s) => {
        const issuer = (tokens as { issuer?: string }).issuer;
        if (s.tokens?.access_token === tokens.access_token && issuer) s.tokens = { ...s.tokens, issuer } as OAuthTokens;
      });
      return;
    }
    await this.update((s) => {
      delete s.lostAt;
      delete s.lostReason;
      // A refresh response may omit the refresh token: keep the one we had.
      const refresh = tokens.refresh_token ?? s.tokens?.refresh_token;
      s.tokens = { ...tokens, ...(refresh ? { refresh_token: refresh } : {}) };
      s.tokensAt = new Date().toISOString();
    });
  }

  async redirectToAuthorization(url: URL): Promise<void> {
    if (this.o.onRedirect) return this.o.onRedirect(url);
    const st = this.o.mode === 'user' ? await this.o.store.load() : {};
    const held = st.tokens;
    if (held?.refresh_token) {
      // The sign-in is still stored; renewing it failed for a passing reason (server or network).
      throw new SignInNeededError(`Could not renew the sign-in to "${this.o.targetName}" just now (its sign-in server did not answer); Cerebro tries again on the next call.`);
    }
    throw new SignInNeededError(
      this.o.mode === 'user'
        ? st.lostReason
          ? `The sign-in to "${this.o.targetName}" ended: ${st.lostReason} Use Sign in on this target under MCP Gateway → Targets.`
          : `Not signed in to "${this.o.targetName}" (or the sign-in expired). Use Sign in on this target under MCP Gateway → Targets.`
        : `"${this.o.targetName}" asked for an interactive sign-in; use "OAuth: sign in" for this target instead of client credentials.`,
    );
  }

  async saveCodeVerifier(verifier: string): Promise<void> {
    await this.update((s) => { s.verifier = verifier; });
  }

  async codeVerifier(): Promise<string> {
    const v = (await this.o.store.load()).verifier;
    if (!v) throw new Error('No sign-in is in progress for this target.');
    return v;
  }

  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): Promise<void> {
    await this.update((s) => {
      if (scope === 'all' || scope === 'tokens') {
        // Only drop the sign-in the server refused: if it was renewed meanwhile, keep the new one.
        const stale = s.tokens?.refresh_token && this.lastRefresh && s.tokens.refresh_token !== this.lastRefresh;
        if (!stale && s.tokens) {
          if (!this.o.onRedirect && this.o.mode === 'user') {
            s.lostAt = new Date().toISOString();
            s.lostReason = scope === 'all'
              ? 'The server no longer accepts the client Cerebro registered.'
              : 'The server refused to renew the sign-in (it was revoked, or it expired).';
          }
          delete s.tokens;
          delete s.tokensAt;
        }
      }
      if (scope === 'all' || scope === 'client') delete s.client;
      if (scope === 'all' || scope === 'verifier') delete s.verifier;
    });
  }
}
