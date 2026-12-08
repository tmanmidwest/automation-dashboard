import { randomBytes } from 'crypto';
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

  private async current(): Promise<UpstreamOAuthState> {
    if (!this.cached) this.cached = await this.o.store.load();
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
    return (await this.current()).tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    await this.update((s) => {
      // A refresh response may omit the refresh token: keep the one we had.
      const refresh = tokens.refresh_token ?? s.tokens?.refresh_token;
      s.tokens = { ...tokens, ...(refresh ? { refresh_token: refresh } : {}) };
      s.tokensAt = new Date().toISOString();
    });
  }

  redirectToAuthorization(url: URL): void {
    if (this.o.onRedirect) return this.o.onRedirect(url);
    throw new SignInNeededError(
      this.o.mode === 'user'
        ? `Not signed in to "${this.o.targetName}" (or the sign-in expired). Use Sign in on this target under MCP Gateway → Targets.`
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
      if (scope === 'all' || scope === 'tokens') { delete s.tokens; delete s.tokensAt; }
      if (scope === 'all' || scope === 'client') delete s.client;
      if (scope === 'all' || scope === 'verifier') delete s.verifier;
    });
  }
}
