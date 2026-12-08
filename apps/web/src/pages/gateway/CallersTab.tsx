import { useEffect, useMemo, useState } from 'react';
import { Ban, Check, Loader2, Pencil, Undo2 } from 'lucide-react';
import type {
  GatewayAccess,
  GatewayCallersView,
  GatewayClientView,
  GatewayEndpointView,
  GatewayGrantInput,
  GatewayGrantView,
  GatewayPrincipalType,
} from '@cerebro/shared';
import { api, ApiError } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { ago, panelCls, rowCls, selectCls, stripCls } from './ui';

const SOURCE_LABEL: Record<GatewayClientView['source'], string> = {
  admin: 'Added in Settings',
  dcr: 'Registered itself',
  cimd: 'Metadata document',
};

const TYPE_LABEL: Record<GatewayPrincipalType, string> = {
  user: 'Person',
  api_token: 'API token',
  oauth_client: 'Machine client',
};

/**
 * Who may use which endpoint: grants (deny by default), apps waiting for approval after
 * registering themselves, and the apps people have signed in with.
 */
export function CallersTab({ canManage, addNonce, onSummary }: {
  canManage: boolean;
  addNonce: number;
  onSummary: (s: { pending?: number }) => void;
}) {
  const [data, setData] = useState<GatewayCallersView | null>(null);
  const [endpoints, setEndpoints] = useState<GatewayEndpointView[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [form, setForm] = useState<GrantForm | null>(null);
  const [showRevoked, setShowRevoked] = useState(false);
  const [seenNonce] = useState(addNonce);

  async function load() {
    try {
      const [d, e] = await Promise.all([
        api.get<GatewayCallersView>('/api/gateway/callers'),
        api.get<GatewayEndpointView[]>('/api/gateway/endpoints'),
      ]);
      setData(d);
      setEndpoints(e);
      onSummary({ pending: d.clients.filter((c) => c.status === 'pending').length });
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Failed to load callers.');
    }
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void load(); }, []);
  useEffect(() => { if (addNonce !== seenNonce) setForm(newGrant(endpoints[0]?.id ?? '')); }, [addNonce, seenNonce, endpoints]);

  async function run(key: string, fn: () => Promise<unknown>) {
    setBusy(key); setErr(null);
    try { await fn(); await load(); }
    catch (e) { setErr(e instanceof ApiError ? e.message : 'That did not work.'); }
    finally { setBusy(null); }
  }

  const pending = data?.clients.filter((c) => c.status === 'pending') ?? [];
  const apps = data?.clients.filter((c) => c.status !== 'pending') ?? [];
  const grants = useMemo(() => (data?.grants ?? []).filter((g) => showRevoked || g.active), [data, showRevoked]);

  if (!data) {
    return err ? <p className="text-sm text-destructive">{err}</p> : <p className="text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>;
  }

  return (
    <div className="space-y-5">
      <p className="text-sm text-muted-foreground">
        Nobody can use an endpoint without a grant on it. A grant for a person covers every way they connect: signing in from
        Claude or Gemini, or their API tokens. Apps that register themselves wait here until you approve them.
      </p>
      {err && <p className="text-sm text-destructive">{err}</p>}

      {pending.length > 0 && (
        <div className={cn(panelCls, 'border-amber-400/40')}>
          <div className={cn(stripCls, 'text-amber-300')}>Waiting for approval · {pending.length}</div>
          {pending.map((c) => (
            <div key={c.id} className={cn(rowCls, 'flex-wrap')}>
              {c.logoUri ? <img src={c.logoUri} alt="" className="h-8 w-8 rounded shrink-0 bg-muted" /> : <div className="h-8 w-8 rounded bg-muted shrink-0" />}
              <div className="min-w-0 flex-1">
                <p className="font-medium truncate">{c.name}</p>
                <p className="text-xs text-muted-foreground truncate">
                  {SOURCE_LABEL[c.source]} · {c.metadataUrl ?? c.clientId} · sends people back to {hosts(c.redirectUris)}
                  {c.registeredFromIp && ` · from ${c.registeredFromIp}`} · {ago(c.createdAt)}
                </p>
              </div>
              {canManage && (
                <div className="flex gap-2">
                  <Button variant="outline" onClick={() => void run(`c:${c.id}`, () => api.post(`/api/gateway/clients/${c.id}/deny`))} disabled={busy === `c:${c.id}`}>
                    <Ban className="h-4 w-4" /> Deny
                  </Button>
                  <Button onClick={() => void run(`c:${c.id}`, () => api.post(`/api/gateway/clients/${c.id}/approve`))} disabled={busy === `c:${c.id}`}>
                    <Check className="h-4 w-4" /> Approve
                  </Button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      <div className={panelCls}>
        <div className={cn(stripCls, 'flex items-center justify-between normal-case tracking-normal')}>
          <span className="uppercase tracking-wider">Grants · {data.grants.filter((g) => g.active).length}</span>
          <label className="flex items-center gap-1.5 text-xs font-normal">
            <input type="checkbox" checked={showRevoked} onChange={(e) => setShowRevoked(e.target.checked)} /> Show revoked and expired
          </label>
        </div>
        {grants.length === 0 && <p className="px-5 py-6 text-sm text-muted-foreground text-center">No grants yet.</p>}
        {grants.map((g) => (
          <div key={g.id} className={cn(rowCls, 'flex-wrap', !g.active && 'opacity-60')}>
            <span className={cn('h-2.5 w-2.5 rounded-full shrink-0', g.active ? 'bg-emerald-500' : 'bg-muted-foreground/40')} />
            <div className="min-w-0 flex-1">
              <p className="font-medium truncate">
                {g.principalLabel} <span className="text-xs font-normal text-muted-foreground">{TYPE_LABEL[g.principalType]}</span>
              </p>
              <p className="text-xs text-muted-foreground truncate">
                {g.principalDetail}{g.actAsEmail && ` · acts as ${g.actAsEmail}`}
                {g.revokedAt ? ` · revoked ${ago(g.revokedAt)}` : g.expiresAt ? ` · ${g.active ? 'expires' : 'expired'} ${new Date(g.expiresAt).toLocaleDateString()}` : ''}
              </p>
            </div>
            <span className="rounded-full bg-muted px-2.5 py-0.5 text-xs whitespace-nowrap">{g.endpointName}</span>
            <span className={cn('rounded px-1.5 py-0.5 text-[11px] whitespace-nowrap', g.access === 'read' ? 'bg-emerald-500/10 text-emerald-300' : 'bg-sky-500/10 text-sky-300')}>
              {g.access === 'read' ? 'Read-only' : 'Full'}
            </span>
            <span className="hidden md:block text-xs text-muted-foreground w-44 truncate" title={limits(g)}>{limits(g)}</span>
            <span className="text-xs text-muted-foreground w-20 text-right tabular-nums">{g.lastUsedAt ? ago(g.lastUsedAt) : 'not used'}</span>
            {canManage && g.active && (
              <div className="flex gap-1">
                <button type="button" title="Edit" className="p-1 text-muted-foreground hover:text-foreground" onClick={() => setForm(grantToForm(g))}><Pencil className="h-4 w-4" /></button>
                <button type="button" title="Revoke" className="p-1 text-muted-foreground hover:text-red-400" disabled={busy === `g:${g.id}`}
                  onClick={() => { if (confirm(`Revoke ${g.principalLabel}'s access to ${g.endpointName}?`)) void run(`g:${g.id}`, () => api.delete(`/api/gateway/grants/${g.id}`)); }}>
                  <Ban className="h-4 w-4" />
                </button>
              </div>
            )}
          </div>
        ))}
      </div>

      <div className={panelCls}>
        <div className={stripCls}>Apps · {apps.length}</div>
        {apps.length === 0 && <p className="px-5 py-6 text-sm text-muted-foreground text-center">No apps have signed in yet.</p>}
        {apps.map((c) => (
          <div key={c.id} className={cn(rowCls, 'flex-wrap', (c.status === 'denied' || c.disabled) && 'opacity-60')}>
            {c.logoUri ? <img src={c.logoUri} alt="" className="h-6 w-6 rounded shrink-0 bg-muted" /> : <div className="h-6 w-6 rounded bg-muted shrink-0" />}
            <div className="min-w-0 flex-1">
              <p className="font-medium truncate">
                {c.name}{' '}
                {c.status === 'denied' && <span className="text-xs font-normal text-red-400">denied</span>}
                {c.disabled && <span className="text-xs font-normal text-amber-400">disabled</span>}
              </p>
              <p className="text-xs text-muted-foreground truncate">
                {c.type === 'machine' ? 'Machine client' : SOURCE_LABEL[c.source]}
                {c.type !== 'machine' && ` · ${c.signedInUsers} ${c.signedInUsers === 1 ? 'person' : 'people'} signed in`}
                {c.approvedBy && ` · approved by ${c.approvedBy}`}
              </p>
            </div>
            <span className="text-xs text-muted-foreground w-20 text-right tabular-nums">{c.lastUsedAt ? ago(c.lastUsedAt) : ''}</span>
            {canManage && c.source !== 'admin' && (
              c.status === 'denied' ? (
                <Button variant="outline" onClick={() => void run(`c:${c.id}`, () => api.post(`/api/gateway/clients/${c.id}/approve`))} disabled={busy === `c:${c.id}`}>
                  <Undo2 className="h-4 w-4" /> Allow again
                </Button>
              ) : (
                <Button variant="outline" onClick={() => { if (confirm(`Block ${c.name}? Everyone signed in with it is signed out.`)) void run(`c:${c.id}`, () => api.post(`/api/gateway/clients/${c.id}/deny`)); }} disabled={busy === `c:${c.id}`}>
                  <Ban className="h-4 w-4" /> Block
                </Button>
              )
            )}
          </div>
        ))}
      </div>

      <GrantDialog
        form={form}
        setForm={setForm}
        data={data}
        endpoints={endpoints}
        onSaved={() => { setForm(null); void load(); }}
      />
    </div>
  );
}

function hosts(uris: string[]): string {
  const hs = [...new Set(uris.map((u) => { try { return new URL(u).host; } catch { return u; } }))];
  return hs.slice(0, 2).join(', ') + (hs.length > 2 ? ` +${hs.length - 2}` : '');
}

function limits(g: GatewayGrantView): string {
  const parts: string[] = [];
  if (g.toolAllow.length) parts.push(`only ${g.toolAllow.join(', ')}`);
  if (g.toolDeny.length) parts.push(`not ${g.toolDeny.join(', ')}`);
  if (g.rateLimitPerMin != null) parts.push(`${g.rateLimitPerMin}/min`);
  return parts.join(' · ') || 'All offered tools';
}

// ── Add / edit grant ────────────────────────────────────────────────

interface GrantForm {
  id?: string;
  endpointId: string;
  principalType: GatewayPrincipalType;
  principalId: string;
  actAsUserId: string;
  access: GatewayAccess;
  toolAllow: string;
  toolDeny: string;
  rateLimitPerMin: string;
  expiresAt: string;
  note: string;
}

export function newGrant(endpointId: string): GrantForm {
  return { endpointId, principalType: 'user', principalId: '', actAsUserId: '', access: 'full', toolAllow: '', toolDeny: '', rateLimitPerMin: '', expiresAt: '', note: '' };
}

export function grantToForm(g: GatewayGrantView): GrantForm {
  return {
    id: g.id, endpointId: g.endpointId, principalType: g.principalType, principalId: g.principalId, actAsUserId: g.actAsUserId ?? '',
    access: g.access, toolAllow: g.toolAllow.join(', '), toolDeny: g.toolDeny.join(', '),
    rateLimitPerMin: g.rateLimitPerMin == null ? '' : String(g.rateLimitPerMin), expiresAt: g.expiresAt ? g.expiresAt.slice(0, 10) : '', note: g.note ?? '',
  };
}

const splitList = (s: string) => s.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);

export function GrantDialog({ form, setForm, data, endpoints, onSaved }: {
  form: GrantForm | null;
  setForm: (f: GrantForm | null) => void;
  data: GatewayCallersView;
  endpoints: GatewayEndpointView[];
  onSaved: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setError(null); }, [form?.id, form === null]);

  const machines = data.clients.filter((c) => c.type === 'machine' && !c.disabled);
  const users = data.users.filter((u) => !u.disabled);
  const tokens = data.tokens.filter((t) => !t.revoked);

  async function save() {
    if (!form) return;
    setSaving(true); setError(null);
    const body: Partial<GatewayGrantInput> = {
      access: form.access,
      toolAllow: splitList(form.toolAllow),
      toolDeny: splitList(form.toolDeny),
      rateLimitPerMin: form.rateLimitPerMin.trim() === '' ? null : Number(form.rateLimitPerMin),
      expiresAt: form.expiresAt ? new Date(`${form.expiresAt}T23:59:59`).toISOString() : null,
      note: form.note || null,
      ...(form.principalType === 'oauth_client' ? { actAsUserId: form.actAsUserId || null } : {}),
    };
    try {
      if (form.id) await api.put(`/api/gateway/grants/${form.id}`, body);
      else await api.post('/api/gateway/grants', { ...body, endpointId: form.endpointId, principalType: form.principalType, principalId: form.principalId });
      onSaved();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Failed to save.');
    } finally {
      setSaving(false);
    }
  }

  const editing = !!form?.id;
  return (
    <Dialog
      open={!!form}
      onClose={() => { if (!saving) setForm(null); }}
      title={editing ? 'Edit grant' : 'Add grant'}
      description="Let a person, one API token or a machine client use an endpoint."
      footer={
        <>
          <Button variant="outline" onClick={() => setForm(null)} disabled={saving}>Cancel</Button>
          <Button onClick={save} disabled={saving || !form?.endpointId || !form?.principalId}>{saving && <Loader2 className="h-4 w-4 animate-spin" />}{editing ? 'Save' : 'Add grant'}</Button>
        </>
      }
    >
      {form && (
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label>Endpoint</Label>
            <select className={selectCls} value={form.endpointId} disabled={editing} onChange={(e) => setForm({ ...form, endpointId: e.target.value })}>
              {endpoints.map((e) => <option key={e.id} value={e.id}>{e.name} ({e.path})</option>)}
            </select>
          </div>
          <div className="space-y-1.5">
            <Label>Who</Label>
            <div className="flex gap-1">
              {(['user', 'api_token', 'oauth_client'] as GatewayPrincipalType[]).map((t) => (
                <button key={t} type="button" disabled={editing} onClick={() => setForm({ ...form, principalType: t, principalId: '' })}
                  className={cn('rounded-full px-3 py-1 text-xs', form.principalType === t ? 'bg-primary/20 text-foreground' : 'bg-muted text-muted-foreground', editing && 'opacity-60')}>
                  {TYPE_LABEL[t]}
                </button>
              ))}
            </div>
            <select className={selectCls} value={form.principalId} disabled={editing} onChange={(e) => setForm({ ...form, principalId: e.target.value })}>
              <option value="">Choose…</option>
              {form.principalType === 'user' && users.map((u) => <option key={u.id} value={u.id}>{u.email} ({u.roleName})</option>)}
              {form.principalType === 'api_token' && tokens.map((t) => <option key={t.id} value={t.id}>{t.name} · {t.ownerEmail}</option>)}
              {form.principalType === 'oauth_client' && machines.map((c) => <option key={c.clientId} value={c.clientId}>{c.name}</option>)}
            </select>
            <p className="text-xs text-muted-foreground">
              {form.principalType === 'user' && 'Covers their sign-ins from AI apps and all their API tokens.'}
              {form.principalType === 'api_token' && 'Just this token; it takes precedence over its owner\'s own grant.'}
              {form.principalType === 'oauth_client' && (machines.length ? 'A service using client credentials. Create machine clients in Settings → OAuth clients.' : 'No machine clients yet. Create one in Settings → OAuth clients.')}
            </p>
          </div>
          {form.principalType === 'oauth_client' && (
            <div className="space-y-1.5">
              <Label>Acts as</Label>
              <select className={selectCls} value={form.actAsUserId} onChange={(e) => setForm({ ...form, actAsUserId: e.target.value })}>
                <option value="">Choose a person…</option>
                {users.map((u) => <option key={u.id} value={u.id}>{u.email} ({u.roleName})</option>)}
              </select>
              <p className="text-xs text-muted-foreground">Cerebro&apos;s own tools run with this person&apos;s permissions.</p>
            </div>
          )}
          <div className="space-y-1.5">
            <Label>Access</Label>
            <select className={selectCls} value={form.access} onChange={(e) => setForm({ ...form, access: e.target.value as GatewayAccess })}>
              <option value="full">Full: every tool the endpoint offers</option>
              <option value="read">Read-only: only tools marked read-only</option>
            </select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>Only these tools</Label>
              <Input value={form.toolAllow} onChange={(e) => setForm({ ...form, toolAllow: e.target.value })} placeholder="all; e.g. home__*" />
            </div>
            <div className="space-y-1.5">
              <Label>Never these tools</Label>
              <Input value={form.toolDeny} onChange={(e) => setForm({ ...form, toolDeny: e.target.value })} placeholder="e.g. *delete*" />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>Calls a minute</Label>
              <Input type="number" min={0} value={form.rateLimitPerMin} onChange={(e) => setForm({ ...form, rateLimitPerMin: e.target.value })} placeholder="endpoint's limit" />
            </div>
            <div className="space-y-1.5">
              <Label>Expires</Label>
              <Input type="date" value={form.expiresAt} onChange={(e) => setForm({ ...form, expiresAt: e.target.value })} />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label>Note</Label>
            <Input value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} placeholder="Optional" />
          </div>
          {error && <p className="text-sm text-red-500">{error}</p>}
        </div>
      )}
    </Dialog>
  );
}
