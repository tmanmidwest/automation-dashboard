import 'express-session';
import type { SessionUser } from '@cerebro/shared';

declare module 'express-session' {
  interface SessionData {
    userId?: string;
    /** Transient state for an in-flight SSO auth-code flow. */
    sso?: { providerId: string; state: string; nonce: string; codeVerifier: string };
    /**
     * Transient state for an in-flight SSO *re-authentication* (step-up) flow — a
     * fresh IdP round-trip demanded before a sensitive action (e.g. revealing a
     * vault secret) by a user who signs in via SSO and therefore has no password
     * or TOTP to re-check. Kept separate from `sso` so a step-up can never be
     * mistaken for a login and never mints a new session.
     */
    ssoReauth?: { providerId: string; state: string; nonce: string; codeVerifier: string };
    /**
     * When the current user last completed an SSO step-up re-authentication (epoch
     * ms). Sensitive endpoints treat it as valid only within a short window.
     */
    reauthAt?: number;
    /**
     * Half-authenticated state between a correct password and TOTP verification.
     * The session has NO `userId` while this is set, so SessionAuthGuard treats it
     * as unauthenticated — protected routes stay unreachable until the second factor.
     */
    pendingMfa?: { userId: string; expiresAt: number; attempts: number };
  }
}

declare module 'express' {
  interface Request {
    /** Populated by SessionAuthGuard from either a session or a bearer token. */
    user?: SessionUser;
    /** Which credential authenticated the request. */
    principalType?: 'session' | 'token';
    /** The ApiToken id, when the request was authenticated by a static API token. */
    apiTokenId?: string;
    /** The OAuth client_id, when the request was authenticated by an OAuth access token. */
    oauthClientId?: string;
    /** A machine OAuth client (client_credentials): `user` is a stand-in, not a person. */
    machineClient?: boolean;
    /** OAuth tokens: the resource path the token is bound to (RFC 8707), if any. */
    oauthAudience?: string | null;
  }
}
