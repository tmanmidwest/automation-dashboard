import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ShieldCheck, AlertTriangle } from 'lucide-react';
import type { GatewayConsentEndpoint, Permission } from '@cerebro/shared';

/** A scope that grants write/action access (not read-only). Mirrors shared's isWriteScope;
 *  inlined because the web only imports types from the (CJS-built) shared package. */
const isWriteScope = (s: Permission): boolean => !s.endsWith(':read');
import { api, ApiError } from '@/lib/api';
import { AuthFrame } from '@/components/AuthFrame';
import { Button } from '@/components/ui/button';

interface ConsentInfo {
  clientId: string;
  clientName: string;
  scopes: Permission[];
  /** A self-registered app nobody has approved yet. */
  needsApproval?: boolean;
  canApprove?: boolean;
  source?: 'admin' | 'dcr' | 'cimd';
  metadataUrl?: string | null;
  clientUri?: string | null;
  logoUri?: string | null;
  redirectHost?: string | null;
  registeredFromIp?: string | null;
  /** The MCP Gateway endpoint the app asks to use, when it names one. */
  endpoint?: GatewayConsentEndpoint | null;
}

const SCOPE_LABELS: Record<string, string> = {
  'connectors:read': 'Read connectors and their resources',
  'monitors:read': 'Read uptime monitors and status',
  'logs:read': 'Read application logs',
  'audit:read': 'Read the audit trail',
  'users:read': 'Read user accounts',
  'settings:read': 'Read application settings',
  'automations:read': 'Read automation rules and run history',
  'replicator:read': 'Read App Replicator apps, deployments, and update status',
  'connectors:action': 'Perform connector actions — start/stop/reboot resources, run operations',
  'monitors:write': 'Manage monitors — pause, resume, and trigger checks',
  'automations:write': 'Author, enable/disable, and test automation rules',
  'notifications:send': 'Send notifications through the configured channels',
};

export function Consent() {
  const [params] = useSearchParams();
  const [info, setInfo] = useState<ConsentInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const qs = params.toString();

  useEffect(() => {
    (async () => {
      try {
        const data = await api.get<ConsentInfo>(
          `/api/oauth/consent-info?client_id=${encodeURIComponent(params.get('client_id') ?? '')}` +
            `&redirect_uri=${encodeURIComponent(params.get('redirect_uri') ?? '')}` +
            `&scope=${encodeURIComponent(params.get('scope') ?? '')}` +
            `&resource=${encodeURIComponent(params.get('resource') ?? '')}`,
        );
        setInfo(data);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          // No session — send through login, returning to the authorize endpoint.
          window.location.href = `/login?returnTo=${encodeURIComponent(`/oauth/authorize?${qs}`)}`;
          return;
        }
        setError(err instanceof ApiError ? err.message : 'Could not load the authorization request.');
      }
    })();
  }, [params, qs]);

  async function decide(approve: boolean) {
    setBusy(true);
    setError(null);
    try {
      const payload: Record<string, string | boolean> = { approve };
      for (const k of ['client_id', 'redirect_uri', 'scope', 'state', 'code_challenge', 'code_challenge_method', 'response_type', 'resource']) {
        const v = params.get(k);
        if (v !== null) payload[k] = v;
      }
      const { redirectTo } = await api.post<{ redirectTo: string }>('/api/oauth/authorize/decision', payload);
      window.location.href = redirectTo; // back to the OAuth client
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to submit your decision.');
      setBusy(false);
    }
  }

  return (
    <AuthFrame eyebrow="Authorize">
            {error && (
              <div className="mb-4 text-sm rounded-md border border-destructive/40 bg-destructive/10 text-destructive px-3 py-2">
                {error}
              </div>
            )}

            {!info && !error && <p className="text-sm text-muted-foreground">Loading…</p>}

            {info && (
              <>
                <div className="flex items-center gap-3 mb-4">
                  {info.logoUri ? (
                    <img src={info.logoUri} alt="" className="h-10 w-10 rounded-lg shrink-0 bg-muted" />
                  ) : (
                    <div className="h-10 w-10 rounded-lg bg-primary/15 text-primary grid place-items-center shrink-0">
                      <ShieldCheck className="h-5 w-5" />
                    </div>
                  )}
                  <div>
                    <h1 className="text-lg font-semibold leading-tight">Authorize access</h1>
                    <p className="text-sm text-muted-foreground"><span className="font-medium text-foreground">{info.clientName}</span> wants to access Cerebro.</p>
                  </div>
                </div>

                {info.needsApproval && (
                  <div className="mb-4 text-sm rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 space-y-1">
                    <p className="font-medium text-amber-400">This app is new to Cerebro</p>
                    <p className="text-xs text-muted-foreground">
                      It registered itself{info.source === 'cimd' && info.metadataUrl ? <> from <span className="font-mono break-all">{info.metadataUrl}</span></> : null}
                      {info.registeredFromIp ? <> (from {info.registeredFromIp})</> : null}. After sign-in it sends you back to{' '}
                      <span className="font-mono">{info.redirectHost ?? 'an unknown address'}</span>.
                      {info.canApprove
                        ? ' Allowing also approves the app, so others can sign in with it too. Only allow it if you just started this sign-in.'
                        : ' An administrator has to approve it before anyone can sign in with it.'}
                    </p>
                  </div>
                )}

                {info.endpoint && (
                  <div className="mb-4 rounded-md border border-border px-3 py-2">
                    <p className="text-sm">
                      MCP endpoint <span className="font-medium">{info.endpoint.name}</span>{' '}
                      <span className="text-xs text-muted-foreground font-mono">/gw/{info.endpoint.slug}/mcp</span>
                    </p>
                    {info.endpoint.hasGrant ? (
                      <>
                        <p className="text-xs text-muted-foreground mt-1">
                          {info.endpoint.tools.length} tool{info.endpoint.tools.length === 1 ? '' : 's'}
                          {info.endpoint.access === 'read' ? ', read-only access' : ''}
                          {info.endpoint.tools.some((t) => !t.readOnly) ? `, ${info.endpoint.tools.filter((t) => !t.readOnly).length} of them can change things` : ''}
                        </p>
                        <ul className="mt-1.5 max-h-32 overflow-y-auto text-xs font-mono space-y-0.5">
                          {info.endpoint.tools.map((t) => (
                            <li key={t.name} className={t.destructive ? 'text-red-400' : t.readOnly ? 'text-muted-foreground' : 'text-amber-500'}>{t.name}</li>
                          ))}
                        </ul>
                      </>
                    ) : (
                      <p className="text-xs text-amber-500 mt-1">You have no grant on this endpoint, so the app will be refused there. Ask an administrator for one.</p>
                    )}
                  </div>
                )}

                <p className="text-sm mb-2">{info.endpoint ? "Cerebro's own tools will be limited to:" : 'It will be able to:'}</p>
                <ul className="mb-4 space-y-1.5">
                  {info.scopes.map((s) => {
                    const write = isWriteScope(s);
                    return (
                      <li key={s} className="flex items-start gap-2 text-sm">
                        {write
                          ? <AlertTriangle className="h-4 w-4 mt-0.5 text-amber-500 shrink-0" />
                          : <ShieldCheck className="h-4 w-4 mt-0.5 text-emerald-400 shrink-0" />}
                        <span>{SCOPE_LABELS[s] ?? s}</span>
                      </li>
                    );
                  })}
                </ul>
                {info.scopes.some(isWriteScope) && (
                  <div className="mb-6 text-xs rounded-md border border-amber-500/40 bg-amber-500/10 text-amber-500 px-3 py-2">
                    This grants write access — the app will be able to change your infrastructure, not just read it.
                  </div>
                )}

                <div className="flex gap-2">
                  <Button variant="outline" className="flex-1" onClick={() => decide(false)} disabled={busy}>Deny</Button>
                  <Button className="flex-1" onClick={() => decide(true)} disabled={busy || (info.needsApproval && !info.canApprove)}>
                    {busy ? 'Authorizing…' : info.needsApproval ? 'Approve app and allow' : 'Allow'}
                  </Button>
                </div>
                <p className="mt-3 text-xs text-muted-foreground text-center">You can revoke this later in Settings.</p>
              </>
            )}
    </AuthFrame>
  );
}
