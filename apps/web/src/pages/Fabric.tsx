import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Radio, Plus, Trash2, ShieldOff, Loader2, Copy, Check, Terminal, MonitorSmartphone,
  Server, CircleDot, TerminalSquare, X, KeyRound, Monitor, Film, Play, Pause,
  FolderOpen, Folder, File as FileIcon, FileSymlink, ArrowUp, Upload, Download, FolderPlus, Pencil, RefreshCw,
  ShieldCheck, Search, Network, Tag as TagIcon, LayoutGrid, List as ListIcon,
  Waypoints, Globe, WifiOff, ChevronDown, ChevronRight,
} from 'lucide-react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import Guacamole from 'guacamole-common-js';
import RFB from '@novnc/novnc';
import type {
  FabricAgentDto, FabricEnrollmentDto, FabricAgentStatus, FabricProbeResult, FabricTargetDto,
  FabricSshConnectInput, FabricRdpConnectInput, FabricVncConnectInput, FabricSessionTicket,
  FabricVncSessionTicket, FabricSessionDto, FabricSftpListing, FabricSftpOpenResult, FabricSftpEntry,
  FabricApprovalPending, FabricApprovalStatus, FabricApprovalDto,
  FabricRemoteBrowserTicket, FabricInjectResult, FabricCredentialOption,
} from '@cerebro/shared';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/auth/AuthContext';
import { PageHeader } from '@/components/PageHeader';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog } from '@/components/ui/dialog';
import { ConnectionChip } from '@/components/health/ConnectionChip';
import { InstallCommandBlock, ReinstallDialog, ReissueDialog } from '@/components/fabric/InstallCommand';

const selectCls = 'mt-1 w-full h-9 rounded-md border border-input bg-background/60 px-2 text-sm';

const STATUS: Record<FabricAgentStatus, { label: string; cls: string }> = {
  online: { label: 'Online', cls: 'text-emerald-400' },
  offline: { label: 'Offline', cls: 'text-muted-foreground' },
  pending: { label: 'Awaiting enrollment', cls: 'text-amber-400' },
  revoked: { label: 'Revoked', cls: 'text-destructive' },
  deleting: { label: 'Removal pending', cls: 'text-amber-400' },
};

// OS grouping: friendly labels + a colored pill, and a stable section order.
type OsKey = 'windows' | 'linux' | 'darwin' | 'other';
const OS_ORDER: OsKey[] = ['windows', 'linux', 'darwin', 'other'];
const OS_META: Record<OsKey, { label: string; cls: string }> = {
  windows: { label: 'Windows', cls: 'bg-sky-500/15 text-sky-300 border-sky-500/30' },
  linux: { label: 'Linux', cls: 'bg-amber-500/15 text-amber-300 border-amber-500/30' },
  darwin: { label: 'macOS', cls: 'bg-zinc-400/15 text-zinc-200 border-zinc-400/30' },
  other: { label: 'Other / pending', cls: 'bg-muted text-muted-foreground border-border' },
};
// Waypoint route ordering: grouped by type (SSH → RDP → VNC → Web), then a
// natural, case-insensitive name sort so "box2" lands before "box10".
const ROUTE_KIND_ORDER = ['ssh', 'rdp', 'vnc', 'web'];
const ROUTE_KIND_LABEL: Record<string, string> = { ssh: 'SSH', rdp: 'RDP', vnc: 'VNC', web: 'Web' };
const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
function routeName(t: FabricTargetDto): string {
  return t.label || (t.kind === 'web' ? t.webUrl || 'Remote Browser' : t.host);
}
function routeKindRank(kind: string): number {
  const i = ROUTE_KIND_ORDER.indexOf(kind);
  return i < 0 ? ROUTE_KIND_ORDER.length : i;
}
function compareRoutes(x: FabricTargetDto, y: FabricTargetDto): number {
  return (
    routeKindRank(x.kind) - routeKindRank(y.kind) ||
    x.kind.localeCompare(y.kind) ||
    naturalCollator.compare(routeName(x), routeName(y)) ||
    naturalCollator.compare(x.host, y.host) ||
    x.port - y.port
  );
}
function routeMatches(t: FabricTargetDto, q: string): boolean {
  return `${t.label ?? ''} ${t.host} ${t.port} ${t.group ?? ''} ${t.webUrl ?? ''} ${t.kind}`.toLowerCase().includes(q);
}

function osKey(os?: string | null): OsKey {
  const v = (os || '').toLowerCase();
  // Check darwin/mac BEFORE windows — "darwin" contains the substring "win".
  if (v.includes('darwin') || v.includes('mac')) return 'darwin';
  if (v.includes('windows') || v.includes('win')) return 'windows';
  if (v.includes('linux')) return 'linux';
  return 'other';
}
/** Friendly OS label for display (darwin → macOS). */
function osLabel(os?: string | null, osVersion?: string | null): string {
  if (!os && !osVersion) return '—';
  const base = OS_META[osKey(os)].label;
  return osVersion ? `${base} · ${osVersion}` : base;
}

/** Version-agnostic uninstall one-liner for a machine's OS + mode. A Waypoint must
 *  pass CEREBRO_MODE=waypoint so the uninstaller targets the waypoint service, not
 *  the endpoint agent (they can coexist on one box). */
function uninstallCmd(os?: string | null, mode?: string | null): string {
  const origin = location.origin;
  const wp = mode === 'waypoint';
  if (os === 'windows') {
    return wp
      ? `$env:CEREBRO_MODE='waypoint'; iwr ${origin}/api/fabric/uninstall.ps1 -UseBasicParsing | iex`
      : `iwr ${origin}/api/fabric/uninstall.ps1 -UseBasicParsing | iex`;
  }
  // NB: the mode must be an argument to `sudo` (right of the pipe), not a prefix
  // on `curl` — `CEREBRO_MODE=x curl … | sudo sh` sets it only for curl, so the
  // uninstaller would default to endpoint and remove the wrong service.
  return wp
    ? `curl -fsSL ${origin}/api/fabric/uninstall.sh | sudo CEREBRO_MODE=waypoint sh`
    : `curl -fsSL ${origin}/api/fabric/uninstall.sh | sudo sh`;
}

/** Per-target remembered RDP options (this browser). */
interface RdpPrefs {
  resolution?: string;
  colorDepth?: string;
  security?: string;
  consoleSession?: boolean;
  enableEffects?: boolean;
  enableAudio?: boolean;
}
function loadRdpPrefs(targetId: string): RdpPrefs {
  try {
    return JSON.parse(localStorage.getItem(`fabric.rdp.${targetId}`) || '{}') as RdpPrefs;
  } catch {
    return {};
  }
}
function saveRdpPrefs(targetId: string, prefs: RdpPrefs): void {
  try {
    localStorage.setItem(`fabric.rdp.${targetId}`, JSON.stringify(prefs));
  } catch {
    /* storage blocked */
  }
}

/**
 * Resolve a session-open response: a ready ticket opens immediately; a held
 * (four-eyes) request is polled until an approver approves it (then its ticket is
 * returned) or it is denied/expires. `onPending` lets the caller show a "waiting"
 * state. Inlined `pending` check — never import a runtime value from @cerebro/shared.
 */
async function awaitSession<T extends FabricSessionTicket>(
  resp: T | FabricApprovalPending,
  onPending?: () => void,
): Promise<T> {
  if (!('pending' in resp && resp.pending)) return resp as T;
  onPending?.();
  const id = (resp as FabricApprovalPending).approvalId;
  // Poll for up to ~5 minutes (the server-side approval TTL).
  for (let i = 0; i < 150; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    let s: FabricApprovalStatus;
    try {
      s = await api.get<FabricApprovalStatus>(`/api/fabric/approvals/${id}`);
    } catch {
      continue; // transient; keep polling until the TTL
    }
    if (s.state === 'approved' && s.ticket) return s.ticket as unknown as T;
    if (s.state === 'denied') throw new ApiError(403, s.error || 'The session was denied.');
    if (s.state === 'expired') throw new ApiError(408, 'The approval request expired.');
    if (s.state === 'error') throw new ApiError(500, s.error || 'The session failed to start.');
  }
  throw new ApiError(408, 'Timed out waiting for approval.');
}

/** Amber "held for approval" banner shown while a four-eyes request is pending. */
function WaitingApproval() {
  return (
    <div className="mb-3 flex items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-300/90">
      <Loader2 className="h-4 w-4 animate-spin shrink-0" />
      Waiting for an approver to allow this session… (this request expires in a few minutes)
    </div>
  );
}

/**
 * Web (Remote Browser) screen size. The operator picks one each time they connect;
 * the last pick is remembered per user (server-side preference, so it follows them
 * across browsers) and preselected next time. Stored as "fit" or "WxH".
 */
const WEB_RES_PREF = 'fabric.web.resolution';
const WEB_RES_MIN = { w: 640, h: 480 };
const WEB_RES_MAX = { w: 3840, h: 2160 };
const WEB_RES_PRESETS: { value: string; label: string }[] = [
  { value: '1280x720', label: '1280 × 720 (HD)' },
  { value: '1280x800', label: '1280 × 800 (previous fixed size)' },
  { value: '1366x768', label: '1366 × 768 (laptop)' },
  { value: '1440x900', label: '1440 × 900' },
  { value: '1600x900', label: '1600 × 900' },
  { value: '1920x1080', label: '1920 × 1080 (Full HD)' },
  { value: '2560x1440', label: '2560 × 1440 (QHD)' },
];
/** Height of the session viewer's header bar, which "fit" leaves room for. */
const VIEWER_HEADER_PX = 48;
function clampEven(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Math.floor(n))) & ~1;
}
/** "WxH" matching the space the viewer will have in this browser window, so the
 *  remote page renders 1:1 with no scaling (the new tab is the same size). */
function fitGeometry(): string {
  const w = clampEven(window.innerWidth, WEB_RES_MIN.w, WEB_RES_MAX.w);
  const h = clampEven(window.innerHeight - VIEWER_HEADER_PX, WEB_RES_MIN.h, WEB_RES_MAX.h);
  return `${w}x${h}`;
}
function parseGeometry(v: string): { w: number; h: number } | null {
  const m = v.trim().match(/^(\d{3,5})\s*[xX×]\s*(\d{3,5})$/);
  return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
}

/** Whether new sessions open in a new browser tab (default) vs. an in-page overlay. */
const NEWTAB_PREF = 'fabric.openInNewTab';
function prefNewTab(): boolean {
  try {
    return localStorage.getItem(NEWTAB_PREF) !== '0';
  } catch {
    return true;
  }
}
function setPrefNewTab(v: boolean): void {
  try {
    localStorage.setItem(NEWTAB_PREF, v ? '1' : '0');
  } catch {
    /* storage blocked */
  }
}

function relTime(iso?: string | null): string {
  if (!iso) return 'never';
  const s = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function CopyBtn({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      variant="ghost"
      size="icon"
      className="h-8 w-8 shrink-0"
      title="Copy"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        } catch {
          /* clipboard blocked */
        }
      }}
    >
      {done ? <Check className="h-4 w-4 text-emerald-400" /> : <Copy className="h-4 w-4" />}
    </Button>
  );
}

export function Fabric() {
  const { can } = useAuth();
  const canManage = can('fabric:manage');
  const canConnect = can('fabric:connect');
  const canApprove = can('fabric:approve');

  const [agents, setAgents] = useState<FabricAgentDto[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [showCli, setShowCli] = useState(false);
  const [showCa, setShowCa] = useState(false);
  const [showSigning, setShowSigning] = useState(false);
  const [showRemoteBrowser, setShowRemoteBrowser] = useState(false);
  const [showRecordings, setShowRecordings] = useState(false);
  const [enrollment, setEnrollment] = useState<FabricEnrollmentDto | null>(null);
  const [probe, setProbe] = useState<Record<string, { loading?: boolean; result?: FabricProbeResult }>>({});
  const [webBusy, setWebBusy] = useState<Record<string, boolean>>({});
  const [desktopBusy, setDesktopBusy] = useState<Record<string, boolean>>({});
  const [showApprovals, setShowApprovals] = useState(false);
  const [pendingApprovals, setPendingApprovals] = useState(0);
  const [pendingMsg, setPendingMsg] = useState<string | null>(null);
  const [connectFor, setConnectFor] = useState<{ agent: FabricAgentDto; target: FabricTargetDto } | null>(null);
  const [webConnectFor, setWebConnectFor] = useState<{ agent: FabricAgentDto; target: FabricTargetDto } | null>(null);
  const [filesFor, setFilesFor] = useState<{ agent: FabricAgentDto; target: FabricTargetDto } | null>(null);
  const [routesFor, setRoutesFor] = useState<FabricAgentDto | null>(null);
  const [adhocFor, setAdhocFor] = useState<FabricAgentDto | null>(null);
  const [editing, setEditing] = useState<FabricAgentDto | null>(null);
  const [reissueFor, setReissueFor] = useState<FabricAgentDto | null>(null);
  const [reinstallFor, setReinstallFor] = useState<FabricAgentDto | null>(null);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'online' | 'offline'>('all');
  const [view, setView] = useState<'cards' | 'list'>(() => {
    try { return localStorage.getItem('fabric.view') === 'list' ? 'list' : 'cards'; } catch { return 'cards'; }
  });
  // Collapsed Waypoint route sections ("<agentId>" = whole panel,
  // "<agentId>:<kind>" = one type group), remembered per browser.
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    try { return new Set(JSON.parse(localStorage.getItem('fabric.routes.collapsed') || '[]') as string[]); } catch { return new Set(); }
  });
  const toggleCollapsed = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      try { localStorage.setItem('fabric.routes.collapsed', JSON.stringify([...next])); } catch { /* storage blocked */ }
      return next;
    });
  const chooseView = (v: 'cards' | 'list') => {
    setView(v);
    try { localStorage.setItem('fabric.view', v); } catch { /* storage blocked */ }
  };
  type Reconnect = () => Promise<FabricSessionTicket>;
  const [session, setSession] = useState<{ ticket: FabricSessionTicket; title: SessionTitleInput; reopen?: () => void; reconnect?: Reconnect } | null>(null);
  const [rdpSession, setRdpSession] = useState<{ ticket: FabricSessionTicket; title: SessionTitleInput; dynamicResize: boolean; reopen?: () => void; reconnect?: Reconnect } | null>(null);
  const [vncSession, setVncSession] = useState<{ ticket: FabricSessionTicket; title: SessionTitleInput; creds?: { username?: string; password?: string }; reopen?: () => void; reconnect?: Reconnect; remoteBrowser?: boolean } | null>(null);

  /**
   * Launch a session either in a new tab (default) or an in-page overlay. `win`
   * is a blank tab already opened during the user gesture (to dodge popup
   * blockers); we hand it the ticket via localStorage and point it at the
   * session route. Null `win` (blocked or preference off) → overlay.
   */
  const launchViewer = (
    kind: 'ssh' | 'rdp' | 'vnc',
    ticket: FabricSessionTicket,
    title: SessionTitleInput,
    win: Window | null,
    extra?: {
      dynamicResize?: boolean;
      vncCreds?: { username?: string; password?: string };
      reopen?: () => void;
      /** Present when the session can be re-minted after a drop — a saved
       *  credential (SSH/RDP/VNC) or a Remote Browser route (relaunched). */
      reconnectCtx?: ReconnectCtx;
    },
  ) => {
    // Auto-reconnect re-mints after a drop; only offered when we have the ingredients.
    const reconnect = extra?.reconnectCtx ? makeReconnect(extra.reconnectCtx, kind) : undefined;
    if (win) {
      // New-tab sessions run on the standalone page; pass the reconnect ingredients
      // (not the closure) so that page can auto-reconnect too.
      const key = `fabric.session.${Math.random().toString(36).slice(2)}`;
      try {
        localStorage.setItem(
          key,
          JSON.stringify({ kind, ticket, title, dynamicResize: extra?.dynamicResize, vncCreds: extra?.vncCreds, reconnect: extra?.reconnectCtx }),
        );
      } catch {
        /* storage blocked — fall through to overlay */
      }
      win.location.href = `${location.origin}/fabric/session?k=${encodeURIComponent(key)}`;
      return;
    }
    if (kind === 'ssh') setSession({ ticket, title, reopen: extra?.reopen, reconnect });
    else if (kind === 'rdp') setRdpSession({ ticket, title, dynamicResize: !!extra?.dynamicResize, reopen: extra?.reopen, reconnect });
    else setVncSession({ ticket, title, creds: extra?.vncCreds, reopen: extra?.reopen, reconnect, remoteBrowser: extra?.reconnectCtx?.remoteBrowser });
  };

  const openConnect = (agent: FabricAgentDto, t: FabricTargetDto) => {
    // SSH, RDP and VNC all open the credential dialog (VNC can now use a vault
    // credential instead of prompting in-browser every time).
    setConnectFor({ agent, target: t });
  };

  // Remote Browser: ask for a screen size first (RemoteBrowserConnectDialog), which
  // launches the remote browser (takes a few seconds to spin up), then we open the
  // noVNC viewer on its screen.
  const openRemoteBrowser = (agent: FabricAgentDto, t: FabricTargetDto) => {
    setWebConnectFor({ agent, target: t });
  };

  // One-click Remote Desktop: the agent enables the box's desktop remotely (no CLI on the
  // box) and we open a session to it, reusing the same viewer/approval path. The agent may
  // resolve to RDP (real logged-in desktop) or VNC (a bundled virtual desktop on a headless
  // box); the ticket's `proto` tells us which viewer to open.
  const openDesktop = async (agent: FabricAgentDto) => {
    setDesktopBusy((s) => ({ ...s, [agent.id]: true }));
    const win = prefNewTab() ? window.open('about:blank', '_blank') : null;
    try {
      const resp = await api.post<FabricVncSessionTicket | FabricApprovalPending>(`/api/fabric/agents/${agent.id}/desktop-session`);
      const ticket = await awaitSession(resp);
      if (ticket.proto === 'vnc') {
        launchViewer('vnc', ticket, { name: agent.name, note: 'Desktop' }, win, {
          vncCreds: ticket.password ? { username: ticket.username, password: ticket.password } : undefined,
        });
      } else {
        launchViewer('rdp', ticket, { name: agent.name, note: 'Desktop' }, win, { dynamicResize: true });
      }
    } catch (e) {
      win?.close();
      setErr(e instanceof ApiError ? e.message : 'Failed to start Remote Desktop.');
    } finally {
      setDesktopBusy((s) => ({ ...s, [agent.id]: false }));
    }
  };

  const runProbe = async (agentId: string, t: FabricTargetDto) => {
    setProbe((p) => ({ ...p, [t.id]: { loading: true } }));
    try {
      const r = await api.post<FabricProbeResult>(`/api/fabric/agents/${agentId}/targets/${t.id}/probe`);
      setProbe((p) => ({ ...p, [t.id]: { result: r } }));
    } catch (e) {
      setProbe((p) => ({
        ...p,
        [t.id]: { result: { ok: false, error: e instanceof ApiError ? e.message : 'Probe failed.' } },
      }));
    }
  };

  const load = async () => {
    try {
      setAgents(await api.get<FabricAgentDto[]>('/api/fabric/agents'));
      setErr(null);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Failed to load agents.');
    }
  };

  const [pollMs, setPollMs] = useState(10_000);
  useEffect(() => {
    // Poll cadence is operator-tunable (FABRIC_POLL_MS); fetch it once, fall back to 10s.
    api
      .get<{ pollMs: number }>('/api/fabric/config')
      .then((c) => c.pollMs > 0 && setPollMs(c.pollMs))
      .catch(() => {});
  }, []);

  useEffect(() => {
    load();
    // No live push yet — poll to reflect online/offline transitions.
    const id = setInterval(load, pollMs);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pollMs]);

  // Approvers: poll the pending-approval count for the header badge.
  useEffect(() => {
    if (!canApprove) return;
    const tick = () =>
      api.get<FabricApprovalDto[]>('/api/fabric/approvals').then((a) => setPendingApprovals(a.length)).catch(() => undefined);
    tick();
    const id = setInterval(tick, 8_000);
    return () => clearInterval(id);
  }, [canApprove]);

  const revoke = async (a: FabricAgentDto) => {
    if (!confirm(`Revoke "${a.name}"? Its credential is destroyed and it can no longer connect.`)) return;
    try {
      await api.post(`/api/fabric/agents/${a.id}/revoke`);
      await load();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Revoke failed.');
    }
  };

  const trustCa = async (a: FabricAgentDto) => {
    if (!confirm(`Install the Cerebro SSH CA trust on "${a.name}"? The agent edits sshd_config (validated before reload).`)) return;
    try {
      await api.post(`/api/fabric/agents/${a.id}/trust-ca`);
      setErr(null);
      // The agent installs + validates, then reports back; refresh to catch the green shield,
      // or say why it failed instead of leaving the shield grey with no feedback.
      const check = async (final: boolean) => {
        try {
          const list = await api.get<FabricAgentDto[]>('/api/fabric/agents');
          setAgents(list);
          const now = list.find((x) => x.id === a.id);
          if (now?.caTrusted) return true;
          if (now?.caTrustError) { setErr(`${a.name}: ${now.caTrustError}`); return true; }
          if (final) setErr(`${a.name}: no answer from the agent yet about SSH CA trust. Check again in a minute.`);
        } catch { /* next tick or the page's own refresh will catch it */ }
        return false;
      };
      setTimeout(async () => { if (!(await check(false))) setTimeout(() => void check(true), 4000); }, 2500);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Failed to request CA trust.');
    }
  };

  const saveAgent = async (id: string, input: { name?: string; tags?: string[]; notes?: string | null; requireApproval?: boolean }) => {
    const updated = await api.patch<FabricAgentDto>(`/api/fabric/agents/${id}`, input);
    setAgents((prev) => (prev ? prev.map((a) => (a.id === id ? updated : a)) : prev));
  };

  const remove = async (a: FabricAgentDto) => {
    const neverInstalled = a.status === 'pending' && !a.enrolled;
    if (
      !confirm(
        neverInstalled
          ? `Remove "${a.name}"? It was never installed, so it's removed right away and its install command stops working.`
          : `Remove "${a.name}"? It will self-uninstall — now if it's online, otherwise the next time it checks in — and stays listed under "Removal pending" until the box confirms it's gone.`,
      )
    )
      return;
    try {
      await api.delete(`/api/fabric/agents/${a.id}`);
      await load();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Delete failed.');
    }
  };

  // Re-push the uninstall to a pending-removal box that may be online now.
  const retryUninstall = async (a: FabricAgentDto) => {
    try {
      const r = await api.post<{ online: boolean }>(`/api/fabric/agents/${a.id}/uninstall/retry`);
      setErr(null);
      setPendingMsg(
        r.online
          ? `Uninstall re-sent to "${a.name}" — it should drop off the list shortly.`
          : `"${a.name}" isn't connected right now. It'll uninstall automatically the next time it checks in.`,
      );
      setTimeout(load, 2000);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Retry failed.');
    }
  };

  // Purge the tombstone without waiting for an ack (decommissioned / gone box).
  const forceRemove = async (a: FabricAgentDto) => {
    if (
      !confirm(
        `Force-remove "${a.name}" from Cerebro without waiting for it to confirm? Only do this if the box is decommissioned or will never check in again — you're responsible for any manual cleanup on it. This cannot be undone.`,
      )
    )
      return;
    try {
      await api.delete(`/api/fabric/agents/${a.id}/force`);
      setPendingMsg(null);
      await load();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Force-remove failed.');
    }
  };

  // Filter (search + status), then split Waypoints into their own category and
  // group the remaining endpoints by OS — each in a stable order, online first.
  const { groups, waypoints, pending } = useMemo(() => {
    const q = search.trim().toLowerCase();
    const by: Record<OsKey, FabricAgentDto[]> = { windows: [], linux: [], darwin: [], other: [] };
    const wp: FabricAgentDto[] = [];
    const pend: FabricAgentDto[] = [];
    for (const a of agents ?? []) {
      if (statusFilter === 'online' && a.status !== 'online') continue;
      if (statusFilter === 'offline' && a.status === 'online') continue;
      if (q) {
        const hay = [a.name, a.hostname, a.localIp, a.os, a.osVersion, a.notes, ...a.tags,
          ...a.targets.map((t) => `${t.label ?? ''} ${t.host} ${t.group ?? ''} ${t.webUrl ?? ''}`)]
          .filter(Boolean).join(' ').toLowerCase();
        if (!hay.includes(q)) continue;
      }
      if (a.status === 'deleting') pend.push(a);
      else if (a.mode === 'waypoint') wp.push(a);
      else by[osKey(a.os)].push(a);
    }
    const onlineFirst = (x: FabricAgentDto, y: FabricAgentDto) =>
      (x.status === 'online' ? 0 : 1) - (y.status === 'online' ? 0 : 1) || x.name.localeCompare(y.name);
    for (const k of OS_ORDER) by[k].sort(onlineFirst);
    wp.sort(onlineFirst);
    pend.sort((x, y) => x.name.localeCompare(y.name));
    return { groups: by, waypoints: wp, pending: pend };
  }, [agents, search, statusFilter]);
  const totalShown = OS_ORDER.reduce((n, k) => n + groups[k].length, 0) + waypoints.length + pending.length;

  // Target connect chips (+ Files) — shared by the card and the list row.
  const renderConnectChips = (a: FabricAgentDto) => {
    const online = a.status === 'online';
    const isWaypoint = a.mode === 'waypoint';
    const adhoc = isWaypoint && canConnect && a.egressCidrs.length > 0;
    if (a.targets.length === 0 && !adhoc) return null;
    const ssh = a.targets.find((t) => t.kind === 'ssh');
    return (
      <div className="flex flex-wrap gap-1.5">
        {adhoc && (
          <button
            type="button"
            disabled={!online}
            onClick={online ? () => setAdhocFor(a) : undefined}
            title={online ? 'Ad-hoc connect to any in-range host' : 'Waypoint offline'}
            className={`inline-flex items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2 py-1 text-[0.7rem] text-primary ${online ? 'hover:bg-primary/20 cursor-pointer' : 'opacity-40 cursor-default'}`}
          >
            <Waypoints className="h-3 w-3" /> Ad-hoc connect
          </button>
        )}
        {a.targets.map((t) => {
          if (t.kind === 'web') {
            const wb = webBusy[t.id];
            const clickable = online && canConnect;
            return (
              <button
                key={t.id}
                type="button"
                disabled={!clickable || wb}
                onClick={clickable ? () => openRemoteBrowser(a, t) : undefined}
                title={clickable ? `Remote Browser → ${t.webUrl || ''}` : 'Waypoint offline'}
                className={`inline-flex items-center gap-1 rounded-full border border-border/60 bg-muted/40 px-2 py-1 text-[0.7rem] ${clickable ? 'hover:bg-primary/20 hover:text-primary cursor-pointer' : 'opacity-40 cursor-default'}`}
              >
                {wb ? <Loader2 className="h-3 w-3 animate-spin" /> : <Globe className="h-3 w-3" />}
                {t.label || 'Web'}
              </button>
            );
          }
          const pr = probe[t.id];
          const clickable = online && canConnect;
          return (
            <span key={t.id} className="inline-flex items-center rounded-full border border-border/60 bg-muted/40 overflow-hidden">
              <button
                type="button" disabled={!clickable || pr?.loading}
                onClick={clickable ? () => runProbe(a.id, t) : undefined}
                title={clickable ? 'Test tunnel' : undefined}
                className={`inline-flex items-center gap-1 px-2 py-1 text-[0.7rem] ${clickable ? 'hover:bg-muted cursor-pointer' : 'cursor-default'}`}
              >
                {pr?.loading ? <Loader2 className="h-3 w-3 animate-spin" /> : t.kind === 'rdp' ? <MonitorSmartphone className="h-3 w-3" /> : t.kind === 'vnc' ? <Monitor className="h-3 w-3" /> : <Terminal className="h-3 w-3" />}
                {t.kind.toUpperCase()} :{t.port}
              </button>
              {canConnect && (
                <button
                  type="button" disabled={!online}
                  onClick={online ? () => openConnect(a, t) : undefined}
                  title={online ? `Open ${t.kind.toUpperCase()} session${t.hasCredential ? ' (vault credential saved)' : ''}` : 'Agent offline'}
                  className={`inline-flex items-center gap-1 px-2 py-1 border-l border-border/60 ${online ? 'hover:bg-primary/20 cursor-pointer text-primary' : 'opacity-40 cursor-default'}`}
                >
                  <TerminalSquare className="h-3 w-3" />
                  {t.hasCredential && <KeyRound className="h-2.5 w-2.5 opacity-70" />}
                </button>
              )}
            </span>
          );
        })}
        {canConnect && !isWaypoint && a.os === 'linux' && (
          <button
            type="button" disabled={!online || desktopBusy[a.id]}
            onClick={online ? () => openDesktop(a) : undefined}
            title={online ? 'Open the desktop — set up automatically, no command line on the box' : 'Agent offline'}
            className={`inline-flex items-center gap-1 rounded-full border border-border/60 bg-muted/40 px-2 py-1 text-[0.7rem] ${online ? 'hover:bg-primary/20 hover:text-primary cursor-pointer' : 'opacity-40 cursor-default'}`}
          >
            {desktopBusy[a.id] ? <Loader2 className="h-3 w-3 animate-spin" /> : <MonitorSmartphone className="h-3 w-3" />} Remote Desktop
          </button>
        )}
        {canConnect && ssh && (
          <button
            type="button" disabled={!online}
            onClick={online ? () => setFilesFor({ agent: a, target: ssh }) : undefined}
            title={online ? 'Browse & transfer files over SFTP' : 'Agent offline'}
            className={`inline-flex items-center gap-1 rounded-full border border-border/60 bg-muted/40 px-2 py-1 text-[0.7rem] ${online ? 'hover:bg-muted cursor-pointer' : 'opacity-40 cursor-default'}`}
          >
            <FolderOpen className="h-3 w-3" /> Files
          </button>
        )}
      </div>
    );
  };

  // Compact action-icon cluster (edit / trust / revoke / delete) — card + row.
  const renderAgentActions = (a: FabricAgentDto, iconBtn = 'h-8 w-8') => {
    if (!canManage) return null;
    const online = a.status === 'online';
    return (
      <div className="flex items-center gap-0.5 shrink-0">
        {a.mode === 'waypoint' && (
          <Button variant="ghost" size="icon" className={iconBtn} title="Manage routes (LAN targets)" onClick={() => setRoutesFor(a)}>
            <Waypoints className="h-4 w-4 text-primary" />
          </Button>
        )}
        {a.status === 'pending' && !a.enrolled && (
          <Button variant="ghost" size="icon" className={iconBtn} title="Show install command again" onClick={() => setReissueFor(a)}>
            <Copy className="h-4 w-4 text-amber-400" />
          </Button>
        )}
        {(a.enrolled || a.status === 'online' || a.status === 'offline') && a.status !== 'revoked' && a.status !== 'deleting' && (
          <Button variant="ghost" size="icon" className={iconBtn} title="Reinstall agent (repair in place or fresh install)" onClick={() => setReinstallFor(a)}>
            <RefreshCw className="h-4 w-4" />
          </Button>
        )}
        <Button variant="ghost" size="icon" className={iconBtn} title="Edit name, tags & notes" onClick={() => setEditing(a)}>
          <Pencil className="h-4 w-4" />
        </Button>
        <Button
          variant="ghost" size="icon" className={iconBtn}
          disabled={!online}
          title={
            a.caTrusted
              ? 'SSH CA trust installed & validated — click to re-install'
              : a.caTrustError
                ? `SSH CA trust failed: ${a.caTrustError}`
                : online
                  ? 'Install SSH CA trust on this host'
                  : 'Agent offline — CA trust not installed'
          }
          onClick={() => trustCa(a)}
        >
          <ShieldCheck className={`h-4 w-4 ${a.caTrusted ? 'text-emerald-400' : a.caTrustError ? 'text-amber-400' : ''}`} />
        </Button>
        {a.status !== 'revoked' && (
          <Button variant="ghost" size="icon" className={iconBtn} title="Revoke" onClick={() => revoke(a)}>
            <ShieldOff className="h-4 w-4" />
          </Button>
        )}
        <Button variant="ghost" size="icon" className={iconBtn} title="Delete" onClick={() => remove(a)}>
          <Trash2 className="h-4 w-4 text-destructive/80" />
        </Button>
      </div>
    );
  };

  // Compact one-line row for the list-density view.
  const renderAgentRow = (a: FabricAgentDto) => {
    const st = STATUS[a.status];
    const online = a.status === 'online';
    const meta = [a.hostname, a.localIp, osLabel(a.os, a.osVersion), a.agentVersion ? `v${a.agentVersion}` : null]
      .filter(Boolean).join(' · ');
    return (
      <div key={a.id} className="flex items-center gap-3 px-3 py-2">
        <span className={`hidden sm:inline-flex items-center rounded border px-1.5 py-0.5 text-[0.6rem] font-medium shrink-0 ${OS_META[osKey(a.os)].cls}`}>
          {OS_META[osKey(a.os)].label}
        </span>
        <span
          className={`h-2 w-2 rounded-full shrink-0 ${online ? 'bg-emerald-400' : a.status === 'pending' ? 'bg-amber-400' : a.status === 'revoked' ? 'bg-destructive' : 'bg-muted-foreground'}`}
          title={st.label}
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 min-w-0">
            <span className="font-medium text-sm truncate">{a.name}</span>
            {a.caTrusted && <ShieldCheck className="h-3 w-3 text-emerald-400 shrink-0" />}
            {a.tags.slice(0, 3).map((tag) => (
              <span key={tag} className="hidden md:inline rounded bg-secondary/20 px-1.5 py-0.5 text-[0.6rem] text-secondary-foreground/80">{tag}</span>
            ))}
          </div>
          <div className="text-xs text-muted-foreground truncate">{meta || '—'}</div>
        </div>
        <div className="hidden md:flex flex-wrap gap-1.5 justify-end max-w-[45%]">{renderConnectChips(a)}</div>
        {renderAgentActions(a, 'h-7 w-7')}
      </div>
    );
  };

  const renderAgentCard = (a: FabricAgentDto) => {
    const st = STATUS[a.status];
    const online = a.status === 'online';
    return (
      <Card key={a.id} className="overflow-hidden">
        <CardContent className="p-4">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[0.65rem] font-medium ${OS_META[osKey(a.os)].cls}`}>
                  {OS_META[osKey(a.os)].label}
                </span>
                {a.mode === 'waypoint' && (
                  <span className="inline-flex items-center gap-1 rounded border border-primary/40 bg-primary/10 px-1.5 py-0.5 text-[0.65rem] font-medium text-primary" title="A Waypoint: proxies to curated LAN targets">
                    <Waypoints className="h-3 w-3" /> Waypoint
                  </span>
                )}
                <span className="font-semibold text-sm truncate">{a.name}</span>
              </div>
              <div className={`flex items-center gap-1.5 text-xs mt-1 ${st.cls}`}>
                <CircleDot className="h-3.5 w-3.5" /> {st.label}
                {a.lastSeenAt && (
                  <span className="text-muted-foreground">· {online ? relTime(a.lastSeenAt) : `seen ${relTime(a.lastSeenAt)}`}</span>
                )}
              </div>
            </div>
            {renderAgentActions(a)}
          </div>

          <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
            {a.hostname && (<><dt className="text-muted-foreground">Host</dt><dd className="truncate text-foreground/80">{a.hostname}</dd></>)}
            {a.localIp && (
              <><dt className="text-muted-foreground inline-flex items-center gap-1"><Network className="h-3 w-3" /> IP</dt>
                <dd className="text-foreground/80 font-mono">{a.localIp}</dd></>
            )}
            <dt className="text-muted-foreground">OS</dt><dd className="truncate text-foreground/80">{osLabel(a.os, a.osVersion)}</dd>
            {a.agentVersion && (<><dt className="text-muted-foreground">Agent</dt><dd className="text-foreground/80">v{a.agentVersion}</dd></>)}
            {a.connection?.secure != null && (<><dt className="text-muted-foreground">Link</dt><dd><ConnectionChip c={a.connection} /></dd></>)}
          </dl>

          {!a.caTrusted && a.caTrustError && (
            <p className="mt-2 text-[0.7rem] text-amber-400 border-l-2 border-amber-400/60 pl-2">{a.caTrustError}</p>
          )}

          {a.targets.length > 0 && (
            <div className="mt-3 space-y-1.5">
              {renderConnectChips(a)}
              {a.targets.map((t) => {
                const r = probe[t.id]?.result;
                if (!r) return null;
                return (
                  <p key={t.id} className={`text-[0.7rem] ${r.ok ? 'text-emerald-400' : 'text-destructive'}`}>
                    {t.kind.toUpperCase()} :{t.port} —{' '}
                    {r.ok ? `reachable${r.latencyMs != null ? ` (${r.latencyMs}ms)` : ''}${r.banner ? ` · ${r.banner}` : ''}` : r.error || 'unreachable'}
                  </p>
                );
              })}
            </div>
          )}

          {a.mode === 'waypoint' && a.targets.length === 0 && (
            <button
              type="button"
              disabled={!canManage}
              onClick={canManage ? () => setRoutesFor(a) : undefined}
              className={`mt-3 inline-flex items-center gap-1 rounded-full border border-dashed border-primary/40 px-2 py-1 text-[0.7rem] text-primary ${canManage ? 'hover:bg-primary/10' : 'opacity-50'}`}
            >
              <Plus className="h-3 w-3" /> Add routes
            </button>
          )}

          {a.notes && <p className="mt-2 text-xs text-muted-foreground italic border-l-2 border-border/60 pl-2">{a.notes}</p>}

          {a.tags.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1">
              {a.tags.map((tag) => (
                <span key={tag} className="inline-flex items-center gap-1 rounded bg-secondary/20 px-1.5 py-0.5 text-[0.65rem] text-secondary-foreground/80">
                  <TagIcon className="h-2.5 w-2.5 opacity-70" />{tag}
                </span>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    );
  };

  // A single Waypoint route as a compact tile: kind icon + name + host:port +
  // group/credential/host-key marks, with Test / Files / Connect on the right.
  // The type is shown by the section header the tile sits under.
  const routeIcon = (kind: string, cls = 'h-4 w-4') =>
    kind === 'web' ? <Globe className={cls} />
      : kind === 'rdp' ? <MonitorSmartphone className={cls} />
      : kind === 'vnc' ? <Monitor className={cls} />
      : <Terminal className={cls} />;

  const renderRouteRow = (a: FabricAgentDto, t: FabricTargetDto) => {
    const online = a.status === 'online';
    const clickable = online && canConnect;
    const isWeb = t.kind === 'web';
    const pr = probe[t.id];
    const wb = webBusy[t.id];
    const primary = routeName(t);
    const dest = isWeb ? (t.webUrl || '—') : `${t.host}:${t.port}`;
    const r = pr?.result;
    const probeText = r
      ? r.ok ? `reachable${r.latencyMs != null ? ` (${r.latencyMs}ms)` : ''}${r.banner ? ` · ${r.banner}` : ''}` : r.error || 'unreachable'
      : null;
    return (
      <div key={t.id} className="flex items-center gap-2 min-w-0 rounded-md border border-border/60 bg-card/40 px-2.5 py-1.5 hover:border-border">
        <span className="text-primary/80 shrink-0">{routeIcon(t.kind)}</span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="text-sm font-medium truncate" title={primary}>{primary}</span>
            {t.group && <span className="shrink-0 max-w-[7rem] truncate rounded bg-secondary/20 px-1.5 py-px text-[0.6rem] text-secondary-foreground/80" title={t.group}>{t.group}</span>}
            {t.hasCredential && <span className="shrink-0" title="Vault credential saved"><KeyRound className="h-3 w-3 text-emerald-400/80" aria-hidden /></span>}
            {t.hostKeyPinned && <span className="shrink-0" title="Host key pinned"><ShieldCheck className="h-3 w-3 text-emerald-400/80" aria-hidden /></span>}
          </div>
          <div className="text-[0.7rem] text-muted-foreground font-mono truncate" title={dest}>{dest}</div>
          {probeText && (
            <p className={`text-[0.65rem] truncate ${r?.ok ? 'text-emerald-400' : 'text-destructive'}`} title={probeText}>{probeText}</p>
          )}
        </div>
        <div className="flex items-center gap-0.5 shrink-0">
          {!isWeb && (
            <Button
              variant="ghost" size="sm" className="h-7 px-1.5 text-xs"
              disabled={!clickable || pr?.loading}
              title={clickable ? 'Test tunnel reachability' : online ? undefined : 'Waypoint offline'}
              onClick={clickable ? () => runProbe(a.id, t) : undefined}
            >
              {pr?.loading ? <Loader2 className="h-3 w-3 animate-spin" /> : 'Test'}
            </Button>
          )}
          {!isWeb && t.kind === 'ssh' && canConnect && (
            <Button
              variant="ghost" size="icon" className="h-7 w-7"
              disabled={!online}
              title={online ? 'Browse & transfer files over SFTP' : 'Waypoint offline'}
              onClick={online ? () => setFilesFor({ agent: a, target: t }) : undefined}
            >
              <FolderOpen className="h-3.5 w-3.5" />
            </Button>
          )}
          {canConnect && (
            <Button
              size="sm" className="h-7 px-2 text-xs ml-0.5"
              disabled={!clickable || (isWeb && wb)}
              title={online ? (isWeb ? `Open Remote Browser → ${t.webUrl || ''}` : `Open ${t.kind.toUpperCase()} session${t.hasCredential ? ' (vault credential saved)' : ''}`) : 'Waypoint offline'}
              onClick={clickable ? () => (isWeb ? openRemoteBrowser(a, t) : openConnect(a, t)) : undefined}
            >
              {isWeb && wb ? <Loader2 className="h-3 w-3 animate-spin mr-1" /> : <TerminalSquare className="h-3 w-3 mr-1" />}
              Connect
            </Button>
          )}
        </div>
      </div>
    );
  };

  // A Waypoint panel: same identity header as an agent card, but its routes are
  // laid out as a grid of compact tiles, grouped by type (each group sorted by
  // name and collapsible). While searching, only matching routes are shown —
  // unless the Waypoint itself matched — and every section is forced open.
  const renderWaypointCard = (a: FabricAgentDto) => {
    const st = STATUS[a.status];
    const online = a.status === 'online';
    const adhoc = canConnect && a.egressCidrs.length > 0;
    const q = search.trim().toLowerCase();
    const selfMatch = !q || [a.name, a.hostname, a.localIp, a.os, a.osVersion, a.notes, ...a.tags]
      .filter(Boolean).join(' ').toLowerCase().includes(q);
    const allRoutes = [...a.targets].sort(compareRoutes);
    const routes = selfMatch ? allRoutes : allRoutes.filter((t) => routeMatches(t, q));
    const byKind: { kind: string; items: FabricTargetDto[] }[] = [];
    for (const t of routes) {
      const last = byKind[byKind.length - 1];
      if (last && last.kind === t.kind) last.items.push(t);
      else byKind.push({ kind: t.kind, items: [t] });
    }
    const panelOpen = !!q || !collapsed.has(a.id);
    return (
      <Card key={a.id} className="overflow-hidden">
        <CardContent className="p-4">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="inline-flex items-center gap-1 rounded border border-primary/40 bg-primary/10 px-1.5 py-0.5 text-[0.65rem] font-medium text-primary" title="A Waypoint: proxies to curated LAN routes">
                  <Waypoints className="h-3 w-3" /> Waypoint
                </span>
                <span className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[0.65rem] font-medium ${OS_META[osKey(a.os)].cls}`}>
                  {OS_META[osKey(a.os)].label}
                </span>
                <span className="font-semibold text-sm truncate">{a.name}</span>
              </div>
              <div className={`flex items-center gap-1.5 text-xs mt-1 ${st.cls}`}>
                <CircleDot className="h-3.5 w-3.5" /> {st.label}
                {a.hostname && <span className="text-muted-foreground">· {a.hostname}</span>}
                {a.localIp && <span className="text-muted-foreground font-mono">· {a.localIp}</span>}
                {a.agentVersion && <span className="text-muted-foreground">· v{a.agentVersion}</span>}
                {a.lastSeenAt && <span className="text-muted-foreground">· {online ? relTime(a.lastSeenAt) : `seen ${relTime(a.lastSeenAt)}`}</span>}
              </div>
            </div>
            {renderAgentActions(a)}
          </div>

          <div className="mt-3">
            <div className="flex items-center gap-2 mb-1.5">
              <button
                type="button"
                onClick={() => toggleCollapsed(a.id)}
                disabled={!!q || routes.length === 0}
                aria-expanded={panelOpen}
                title={panelOpen ? 'Collapse routes' : 'Expand routes'}
                className="inline-flex items-center gap-1.5 rounded text-muted-foreground hover:text-foreground disabled:hover:text-muted-foreground"
              >
                {routes.length > 0 && (panelOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />)}
                <span className="text-[0.7rem] font-medium uppercase tracking-wide">Routes</span>
                <span className="text-[0.7rem]">{routes.length === allRoutes.length ? routes.length : `${routes.length} of ${allRoutes.length}`}</span>
              </button>
              {!panelOpen && byKind.length > 0 && (
                <span className="text-[0.7rem] text-muted-foreground truncate">
                  {byKind.map((g) => `${g.items.length} ${ROUTE_KIND_LABEL[g.kind] ?? g.kind.toUpperCase()}`).join(' · ')}
                </span>
              )}
              <div className="flex-1 h-px bg-border/60" />
              {canManage && (
                <Button variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={() => setRoutesFor(a)}>
                  <Pencil className="h-3 w-3 mr-1" /> Manage
                </Button>
              )}
            </div>
            {routes.length > 0 ? (
              panelOpen && (
                <div className="space-y-2">
                  {byKind.map((g) => {
                    const key = `${a.id}:${g.kind}`;
                    const open = !!q || !collapsed.has(key);
                    return (
                      <div key={g.kind}>
                        <button
                          type="button"
                          onClick={() => toggleCollapsed(key)}
                          disabled={!!q}
                          aria-expanded={open}
                          className="mb-1 inline-flex items-center gap-1.5 rounded text-[0.7rem] font-medium text-muted-foreground hover:text-foreground disabled:hover:text-muted-foreground"
                        >
                          {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                          <span className="text-primary/80">{routeIcon(g.kind, 'h-3 w-3')}</span>
                          {ROUTE_KIND_LABEL[g.kind] ?? g.kind.toUpperCase()}
                          <span className="font-normal">{g.items.length}</span>
                        </button>
                        {open && (
                          <div className="grid gap-1.5 grid-cols-[repeat(auto-fill,minmax(min(100%,22rem),1fr))]">
                            {g.items.map((t) => renderRouteRow(a, t))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )
            ) : allRoutes.length > 0 ? null : (
              <button
                type="button"
                disabled={!canManage}
                onClick={canManage ? () => setRoutesFor(a) : undefined}
                className={`inline-flex items-center gap-1 rounded-full border border-dashed border-primary/40 px-2 py-1 text-[0.7rem] text-primary ${canManage ? 'hover:bg-primary/10' : 'opacity-50'}`}
              >
                <Plus className="h-3 w-3" /> Add routes
              </button>
            )}
          </div>

          {adhoc && (
            <button
              type="button"
              disabled={!online}
              onClick={online ? () => setAdhocFor(a) : undefined}
              title={online ? 'Ad-hoc connect to any in-range host' : 'Waypoint offline'}
              className={`mt-2 inline-flex items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2 py-1 text-[0.7rem] text-primary ${online ? 'hover:bg-primary/20 cursor-pointer' : 'opacity-40 cursor-default'}`}
            >
              <Waypoints className="h-3 w-3" /> Ad-hoc connect
            </button>
          )}

          {a.notes && <p className="mt-2 text-xs text-muted-foreground italic border-l-2 border-border/60 pl-2">{a.notes}</p>}
          {a.tags.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1">
              {a.tags.map((tag) => (
                <span key={tag} className="inline-flex items-center gap-1 rounded bg-secondary/20 px-1.5 py-0.5 text-[0.65rem] text-secondary-foreground/80">
                  <TagIcon className="h-2.5 w-2.5 opacity-70" />{tag}
                </span>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    );
  };

  // A tombstoned agent/Waypoint awaiting confirmed uninstall: identity + status,
  // the manual uninstall command, and Retry / Force-remove escape hatches.
  const renderPendingCard = (a: FabricAgentDto) => {
    const cmd = uninstallCmd(a.os, a.mode);
    return (
      <Card key={a.id} className="overflow-hidden border-amber-500/30">
        <CardContent className="p-4">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[0.65rem] font-medium text-amber-300">
                  <Trash2 className="h-3 w-3" /> Removal pending
                </span>
                {a.mode === 'waypoint' && (
                  <span className="inline-flex items-center gap-1 rounded border border-primary/40 bg-primary/10 px-1.5 py-0.5 text-[0.65rem] font-medium text-primary">
                    <Waypoints className="h-3 w-3" /> Waypoint
                  </span>
                )}
                <span className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[0.65rem] font-medium ${OS_META[osKey(a.os)].cls}`}>
                  {OS_META[osKey(a.os)].label}
                </span>
                <span className="font-semibold text-sm truncate">{a.name}</span>
              </div>
              <p className="text-xs text-muted-foreground mt-1">
                Will self-uninstall when it next checks in, then drop off this list automatically.
                {a.pendingUninstallBy && <> Requested by {a.pendingUninstallBy}.</>}
              </p>
            </div>
            {canManage && (
              <div className="flex items-center gap-1 shrink-0">
                <Button variant="outline" size="sm" className="h-7 px-2 text-xs" onClick={() => retryUninstall(a)}>
                  <RefreshCw className="h-3 w-3 mr-1" /> Retry now
                </Button>
                <Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-destructive/90 hover:text-destructive" onClick={() => forceRemove(a)}>
                  Force remove
                </Button>
              </div>
            )}
          </div>

          <div className="mt-3">
            <p className="text-[0.7rem] text-muted-foreground mb-1">
              Won't check in again (decommissioned)? Uninstall it by hand on the box{a.mode === 'waypoint' ? ' (mode-aware — targets the Waypoint service)' : ''}:
            </p>
            <div className="flex items-start gap-2 rounded border border-border/60 bg-muted/30 px-2 py-1.5">
              <code className="flex-1 text-xs break-all font-mono">{cmd}</code>
              <CopyBtn text={cmd} />
            </div>
          </div>
        </CardContent>
      </Card>
    );
  };

  return (
    <div>
      <PageHeader
        title="Fabric"
        description="Agent-brokered remote access. Machines dial out to Cerebro — no inbound RDP/SSH exposure."
        actions={
          <>
            {canApprove && (
              <Button variant="outline" onClick={() => setShowApprovals(true)} className={pendingApprovals > 0 ? 'border-amber-500/50 text-amber-300' : ''}>
                <ShieldCheck className="h-4 w-4 mr-1" /> Approvals
                {pendingApprovals > 0 && (
                  <span className="ml-1.5 inline-flex items-center justify-center rounded-full bg-amber-500 text-black text-[0.65rem] font-semibold h-4 min-w-4 px-1">{pendingApprovals}</span>
                )}
              </Button>
            )}
            <Button variant="outline" onClick={() => setShowRecordings(true)}>
              <Film className="h-4 w-4 mr-1" /> Recordings
            </Button>
            {canConnect && (
              <Button variant="outline" onClick={() => setShowCli(true)}>
                <TerminalSquare className="h-4 w-4 mr-1" /> Command line
              </Button>
            )}
            {canConnect && (
              <Button variant="outline" onClick={() => setShowCa(true)}>
                <ShieldCheck className="h-4 w-4 mr-1" /> SSH CA
              </Button>
            )}
            {canManage && (
              <Button variant="outline" onClick={() => setShowSigning(true)}>
                <KeyRound className="h-4 w-4 mr-1" /> Update signing
              </Button>
            )}
            {canManage && (
              <Button variant="outline" onClick={() => setShowRemoteBrowser(true)}>
                <Globe className="h-4 w-4 mr-1" /> Remote Browser
              </Button>
            )}
            {canManage && (
              <Button onClick={() => setAdding(true)}>
                <Plus className="h-4 w-4 mr-1" /> Add machine
              </Button>
            )}
          </>
        }
      />

      {err && (
        <div className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {err}
        </div>
      )}

      {pendingMsg && (
        <div className="mb-4 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm">
          <div className="flex items-start justify-between gap-2">
            <div className="text-amber-300/90 min-w-0">{pendingMsg}</div>
            <button onClick={() => setPendingMsg(null)} className="text-muted-foreground hover:text-foreground shrink-0">
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {agents === null ? (
        <div className="flex items-center gap-2 text-muted-foreground text-sm">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading agents…
        </div>
      ) : agents.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center text-muted-foreground">
            <Radio className="h-8 w-8 mx-auto mb-3 opacity-50" />
            <p>No machines yet.</p>
            {canManage && (
              <p className="text-sm mt-1">
                Click <span className="text-foreground">Add machine</span> to enroll your first Linux or Windows box.
              </p>
            )}
          </CardContent>
        </Card>
      ) : (
        <>
          {/* Toolbar: search + status filter */}
          <div className="flex flex-wrap items-center gap-2 mb-4">
            <div className="relative flex-1 min-w-[14rem] max-w-md">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search name, host, IP, tag, note…" className="pl-8" />
            </div>
            <div className="inline-flex rounded-md border border-border overflow-hidden text-xs">
              {(['all', 'online', 'offline'] as const).map((f) => (
                <button key={f} type="button" onClick={() => setStatusFilter(f)}
                  className={`px-3 py-1.5 capitalize ${statusFilter === f ? 'bg-primary/20 text-primary' : 'hover:bg-muted'}`}>
                  {f}
                </button>
              ))}
            </div>
            <span className="text-xs text-muted-foreground">{totalShown} of {agents.length}</span>
            <div className="inline-flex rounded-md border border-border overflow-hidden ml-auto">
              <button type="button" title="Card view" onClick={() => chooseView('cards')}
                className={`px-2 py-1.5 ${view === 'cards' ? 'bg-primary/20 text-primary' : 'hover:bg-muted text-muted-foreground'}`}>
                <LayoutGrid className="h-4 w-4" />
              </button>
              <button type="button" title="List view" onClick={() => chooseView('list')}
                className={`px-2 py-1.5 border-l border-border ${view === 'list' ? 'bg-primary/20 text-primary' : 'hover:bg-muted text-muted-foreground'}`}>
                <ListIcon className="h-4 w-4" />
              </button>
            </div>
          </div>

          {totalShown === 0 ? (
            <Card><CardContent className="py-10 text-center text-muted-foreground text-sm">No machines match your filters.</CardContent></Card>
          ) : (
            <>
            {waypoints.length > 0 && (
              <section className="mb-5">
                <div className="flex items-center gap-2 mb-2">
                  <span className="inline-flex items-center gap-1 rounded border border-primary/40 bg-primary/10 px-1.5 py-0.5 text-[0.7rem] font-medium text-primary">
                    <Waypoints className="h-3 w-3" /> Waypoints
                  </span>
                  <span className="text-xs text-muted-foreground">{waypoints.length}</span>
                  <div className="flex-1 h-px bg-border/60" />
                </div>
                <div className="grid gap-3">
                  {waypoints.map(renderWaypointCard)}
                </div>
              </section>
            )}
            {pending.length > 0 && (
              <section className="mb-5">
                <div className="flex items-center gap-2 mb-2">
                  <span className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[0.7rem] font-medium text-amber-300">
                    <Trash2 className="h-3 w-3" /> Removal pending
                  </span>
                  <span className="text-xs text-muted-foreground">{pending.length}</span>
                  <div className="flex-1 h-px bg-border/60" />
                </div>
                <div className="grid gap-3 xl:grid-cols-2">
                  {pending.map(renderPendingCard)}
                </div>
              </section>
            )}
            {OS_ORDER.filter((k) => groups[k].length > 0).map((k) => (
              <section key={k} className="mb-5">
                <div className="flex items-center gap-2 mb-2">
                  <span className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[0.7rem] font-medium ${OS_META[k].cls}`}>{OS_META[k].label}</span>
                  <span className="text-xs text-muted-foreground">{groups[k].length}</span>
                  <div className="flex-1 h-px bg-border/60" />
                </div>
                {view === 'cards' ? (
                  <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                    {groups[k].map(renderAgentCard)}
                  </div>
                ) : (
                  <div className="rounded-md border border-border/60 divide-y divide-border/60 bg-card/40">
                    {groups[k].map(renderAgentRow)}
                  </div>
                )}
              </section>
            ))}
            </>
          )}
        </>
      )}

      {showCli && <CliDialog onClose={() => setShowCli(false)} />}
      {showCa && <CaDialog canManage={canManage} onClose={() => setShowCa(false)} />}
      {showSigning && <UpdateSigningDialog canManage={canManage} onClose={() => setShowSigning(false)} />}
      {showRemoteBrowser && <RemoteBrowserDialog canManage={canManage} onClose={() => setShowRemoteBrowser(false)} />}
      {showRecordings && <RecordingsDialog onClose={() => setShowRecordings(false)} />}

      {adding && (
        <AddMachineDialog
          onClose={() => setAdding(false)}
          onEnrolled={(e) => {
            setAdding(false);
            setEnrollment(e);
            load();
          }}
        />
      )}

      {enrollment && <EnrollmentDialog enrollment={enrollment} onClose={() => setEnrollment(null)} />}
      {reissueFor && <ReissueDialog agentId={reissueFor.id} name={reissueFor.name} onClose={() => { setReissueFor(null); void load(); }} />}
      {reinstallFor && <ReinstallDialog agentId={reinstallFor.id} name={reinstallFor.name} onClose={() => setReinstallFor(null)} />}

      {connectFor && connectFor.target.kind === 'rdp' && (
        <RdpConnectDialog
          agent={connectFor.agent}
          target={connectFor.target}
          canManage={canManage}
          onChanged={load}
          onClose={() => setConnectFor(null)}
          onConnected={(ticket, win, opts) => {
            const a = connectFor.agent, t = connectFor.target;
            launchViewer('rdp', ticket, targetSessionTitle(a, t), win, {
              dynamicResize: opts.dynamicResize,
              reopen: () => { setRdpSession(null); setConnectFor({ agent: a, target: t }); },
              reconnectCtx: t.hasCredential ? { agentId: a.id, targetId: t.id } : undefined,
            });
            setConnectFor(null);
          }}
        />
      )}

      {connectFor && connectFor.target.kind === 'ssh' && (
        <SshConnectDialog
          agent={connectFor.agent}
          target={connectFor.target}
          canManage={canManage}
          onChanged={load}
          onClose={() => setConnectFor(null)}
          onConnected={(ticket, win) => {
            const a = connectFor.agent, t = connectFor.target;
            launchViewer('ssh', ticket, targetSessionTitle(a, t), win, {
              reopen: () => { setSession(null); setConnectFor({ agent: a, target: t }); },
              reconnectCtx: t.hasCredential ? { agentId: a.id, targetId: t.id } : undefined,
            });
            setConnectFor(null);
          }}
        />
      )}

      {webConnectFor && (
        <RemoteBrowserConnectDialog
          agent={webConnectFor.agent}
          target={webConnectFor.target}
          onClose={() => setWebConnectFor(null)}
          onConnected={(ticket, win, geometry) => {
            const a = webConnectFor.agent, t = webConnectFor.target;
            launchViewer('vnc', ticket, targetSessionTitle(a, t), win, {
              vncCreds: ticket.password ? { password: ticket.password } : undefined,
              // On a drop, relaunch a fresh Remote Browser container for this route at
              // the same screen size (auto-reconnect + the manual "Reconnect" button).
              // No saved credential needed — the server re-derives everything else.
              reconnectCtx: { agentId: a.id, targetId: t.id, remoteBrowser: true, geometry },
            });
            setWebConnectFor(null);
          }}
        />
      )}

      {connectFor && connectFor.target.kind === 'vnc' && (
        <VncConnectDialog
          agent={connectFor.agent}
          target={connectFor.target}
          canManage={canManage}
          onChanged={load}
          onClose={() => setConnectFor(null)}
          onConnected={(ticket, win) => {
            const a = connectFor.agent, t = connectFor.target;
            launchViewer('vnc', ticket, targetSessionTitle(a, t), win, {
              vncCreds: ticket.username || ticket.password ? { username: ticket.username, password: ticket.password } : undefined,
              reopen: () => { setVncSession(null); setConnectFor({ agent: a, target: t }); },
              reconnectCtx: t.hasCredential ? { agentId: a.id, targetId: t.id } : undefined,
            });
            setConnectFor(null);
          }}
        />
      )}

      {filesFor && (
        <FilesBrowser
          agent={filesFor.agent}
          target={filesFor.target}
          onClose={() => setFilesFor(null)}
        />
      )}

      {editing && (
        <EditAgentDialog agent={editing} onClose={() => setEditing(null)} onSave={saveAgent} />
      )}

      {routesFor && (
        <RoutesDialog
          agent={routesFor}
          onClose={() => setRoutesFor(null)}
          onChanged={(updated) => {
            setAgents((prev) => (prev ? prev.map((x) => (x.id === updated.id ? updated : x)) : prev));
            setRoutesFor(updated);
          }}
        />
      )}

      {adhocFor && (
        <AdhocConnectDialog
          agent={adhocFor}
          onClose={() => setAdhocFor(null)}
          onLaunch={(kind, ticket, title, win, extra) => {
            launchViewer(kind, ticket, title, win, extra);
            setAdhocFor(null);
          }}
        />
      )}

      {showApprovals && (
        <ApprovalsDialog onClose={() => setShowApprovals(false)} onCountChange={setPendingApprovals} />
      )}

      {session && <SshTerminal session={session.ticket} title={session.title} onClose={() => setSession(null)} onReconnect={session.reopen} reconnect={session.reconnect} />}
      {rdpSession && (
        <RdpViewer
          session={rdpSession.ticket}
          title={rdpSession.title}
          dynamicResize={rdpSession.dynamicResize}
          onClose={() => setRdpSession(null)}
          onReconnect={rdpSession.reopen}
          reconnect={rdpSession.reconnect}
        />
      )}
      {vncSession && <VncViewer session={vncSession.ticket} title={vncSession.title} creds={vncSession.creds} onClose={() => setVncSession(null)} onReconnect={vncSession.reopen} reconnect={vncSession.reconnect} remoteBrowser={vncSession.remoteBrowser} />}
    </div>
  );
}

function AddMachineDialog({
  onClose,
  onEnrolled,
}: {
  onClose: () => void;
  onEnrolled: (e: FabricEnrollmentDto) => void;
}) {
  const [name, setName] = useState('');
  const [os, setOs] = useState('linux');
  const [mode, setMode] = useState<'endpoint' | 'waypoint'>('endpoint');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const submit = async () => {
    if (!name.trim()) {
      setErr('Give the machine a name.');
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const e = await api.post<FabricEnrollmentDto>('/api/fabric/agents', { name: name.trim(), os, mode });
      onEnrolled(e);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Failed to create agent.');
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title="Add machine"
      description="Creates a one-time enrollment token and the install command to run on the box."
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button onClick={submit} disabled={busy}>
            {busy ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Plus className="h-4 w-4 mr-1" />}
            Create enrollment
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {err && <p className="text-sm text-destructive">{err}</p>}
        <div>
          <Label>Type</Label>
          <div className="mt-1 grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setMode('endpoint')}
              className={`flex flex-col items-start gap-1 rounded-md border p-2.5 text-left text-xs ${mode === 'endpoint' ? 'border-primary bg-primary/10' : 'border-input hover:bg-muted/40'}`}
            >
              <span className="inline-flex items-center gap-1.5 font-medium text-sm"><Server className="h-4 w-4" /> Endpoint agent</span>
              <span className="text-muted-foreground">Remote access to this one box (its own SSH/RDP/VNC).</span>
            </button>
            <button
              type="button"
              onClick={() => setMode('waypoint')}
              className={`flex flex-col items-start gap-1 rounded-md border p-2.5 text-left text-xs ${mode === 'waypoint' ? 'border-primary bg-primary/10' : 'border-input hover:bg-muted/40'}`}
            >
              <span className="inline-flex items-center gap-1.5 font-medium text-sm"><Waypoints className="h-4 w-4" /> Waypoint</span>
              <span className="text-muted-foreground">A gateway into the network where you install it — reach any host on that network. Deploy one per network.</span>
            </button>
          </div>
        </div>
        <div>
          <Label htmlFor="fab-name">Name</Label>
          <Input id="fab-name" value={name} onChange={(e) => setName(e.target.value)} placeholder={mode === 'waypoint' ? 'dmz-waypoint-01' : 'prod-web-01'} autoFocus />
        </div>
        <div>
          <Label htmlFor="fab-os">Operating system</Label>
          <select id="fab-os" className={selectCls} value={os} onChange={(e) => setOs(e.target.value)}>
            <option value="linux">Linux</option>
            <option value="macos">macOS</option>
            <option value="windows">Windows</option>
          </select>
        </div>
        {mode === 'waypoint' && (
          <p className="text-xs text-muted-foreground">
            Install it on any box that can reach the target network (a DMZ, a client site, another VLAN). Once it's
            online, add the hosts on <span className="italic">that</span> network (SSH/RDP/VNC) from its
            <Waypoints className="inline h-3 w-3 mx-1" /> routes panel.
          </p>
        )}
      </div>
    </Dialog>
  );
}

function EnrollmentDialog({
  enrollment,
  onClose,
}: {
  enrollment: FabricEnrollmentDto;
  onClose: () => void;
}) {
  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      title={`Enroll ${enrollment.agent.name}`}
      description="Run this on the machine. Need it again later? Use the copy icon on the agent while it's awaiting enrollment."
      footer={<Button onClick={onClose}>Done</Button>}
    >
      <div className="space-y-4">
        <InstallCommandBlock enrollment={enrollment} />
        <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-300/90">
          The agent connects outbound only — no inbound firewall rule is needed. You can safely deny inbound 22/3389 on
          this machine's security group.
        </div>
      </div>
    </Dialog>
  );
}

function fmtTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
function sessionDuration(s: FabricSessionDto): string {
  if (!s.endedAt) return 'in progress';
  return fmtTime(new Date(s.endedAt).getTime() - new Date(s.startedAt).getTime());
}

function RecordingsDialog({ onClose }: { onClose: () => void }) {
  const [sessions, setSessions] = useState<FabricSessionDto[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [playing, setPlaying] = useState<FabricSessionDto | null>(null);

  useEffect(() => {
    api
      .get<FabricSessionDto[]>('/api/fabric/sessions')
      .then((all) => setSessions(all.filter((s) => s.hasRecording)))
      .catch((e) => setErr(e instanceof ApiError ? e.message : 'Failed to load recordings.'));
  }, []);

  return (
    <>
      <Dialog
        open
        onClose={onClose}
        size="lg"
        title="Session recordings"
        description="Recorded RDP sessions. Click to play back."
        footer={<Button onClick={onClose}>Close</Button>}
      >
        {err && <p className="text-sm text-destructive">{err}</p>}
        {sessions === null ? (
          <div className="flex items-center gap-2 text-muted-foreground text-sm py-6">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading…
          </div>
        ) : sessions.length === 0 ? (
          <p className="text-sm text-muted-foreground py-6">
            No recordings yet. RDP sessions are recorded automatically.
          </p>
        ) : (
          <div className="divide-y divide-border/60 max-h-[60vh] overflow-y-auto">
            {sessions.map((s) => (
              <div key={s.id} className="flex items-center justify-between gap-2 py-2">
                <div className="min-w-0 text-sm">
                  <div className="truncate">
                    {s.agentName ?? s.agentId}{' '}
                    <span className="uppercase text-[0.65rem] text-muted-foreground">{s.targetKind}</span>
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {new Date(s.startedAt).toLocaleString()} · {sessionDuration(s)}
                  </div>
                </div>
                <Button size="sm" variant="outline" onClick={() => setPlaying(s)}>
                  <Play className="h-4 w-4 mr-1" /> Play
                </Button>
              </div>
            ))}
          </div>
        )}
      </Dialog>
      {playing && <RecordingPlayer session={playing} onClose={() => setPlaying(null)} />}
    </>
  );
}

function RecordingPlayer({ session, onClose }: { session: FabricSessionDto; onClose: () => void }) {
  const screenRef = useRef<HTMLDivElement>(null);
  const recRef = useRef<InstanceType<typeof Guacamole.SessionRecording> | null>(null);
  const [ready, setReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [pos, setPos] = useState(0);
  const [dur, setDur] = useState(0);

  useEffect(() => {
    if (!screenRef.current) return;
    const host = screenRef.current;
    const tunnel = new Guacamole.StaticHTTPTunnel(`/api/fabric/recordings/${session.id}`);
    const rec = new Guacamole.SessionRecording(tunnel);
    recRef.current = rec;
    const displayEl = rec.getDisplay().getElement();
    host.appendChild(displayEl);

    rec.onprogress = (duration: number) => {
      setDur(duration);
      setReady(true);
    };
    rec.onplay = () => setPlaying(true);
    rec.onpause = () => setPlaying(false);
    rec.onseek = (p: number) => setPos(p);
    rec.connect();

    const iv = setInterval(() => {
      if (recRef.current?.isPlaying()) setPos(recRef.current.getPosition());
    }, 250);

    return () => {
      clearInterval(iv);
      try {
        rec.disconnect();
      } catch {
        /* ignore */
      }
      if (displayEl.parentNode === host) host.removeChild(displayEl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.id]);

  const toggle = () => {
    const r = recRef.current;
    if (!r) return;
    if (r.isPlaying()) r.pause();
    else r.play();
  };

  return (
    <div className="fixed inset-0 z-[60] bg-black flex flex-col">
      <div className="h-12 shrink-0 bg-sidebar border-b border-border flex items-center justify-between px-4">
        <span className="text-sm inline-flex items-center gap-2">
          <Film className="h-4 w-4 text-primary" />
          <span className="text-muted-foreground">Recording ·</span> {session.agentName ?? session.agentId}
        </span>
        <Button variant="ghost" size="sm" onClick={onClose}>
          <X className="h-4 w-4 mr-1" /> Close
        </Button>
      </div>
      <div className="shrink-0 flex items-center gap-3 px-4 py-2 border-b border-border bg-sidebar/60">
        <Button variant="ghost" size="icon" className="h-8 w-8" onClick={toggle} disabled={!ready}>
          {playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
        </Button>
        <span className="text-xs tabular-nums text-muted-foreground w-12 text-right">{fmtTime(pos)}</span>
        <input
          type="range"
          min={0}
          max={dur || 1}
          value={Math.min(pos, dur)}
          onChange={(e) => {
            const v = Number(e.target.value);
            setPos(v);
            recRef.current?.seek(v);
          }}
          className="flex-1 accent-[hsl(var(--primary))]"
          disabled={!ready}
        />
        <span className="text-xs tabular-nums text-muted-foreground w-12">{fmtTime(dur)}</span>
      </div>
      <div ref={screenRef} className="flex-1 relative overflow-auto grid place-items-center">
        {!ready && (
          <div className="absolute inset-0 grid place-items-center text-muted-foreground pointer-events-none">
            <Loader2 className="h-6 w-6 animate-spin" />
          </div>
        )}
      </div>
    </div>
  );
}

interface CaStatus {
  enabled: boolean;
  publicKey?: string;
  fingerprint?: string;
  createdAt?: string;
  ttlMinutes: number;
  autoTrust: boolean;
  hostSetupLinux?: string;
  hostSetupWindows?: string;
  clientTrustLine?: string;
}

function EditAgentDialog({
  agent,
  onClose,
  onSave,
}: {
  agent: FabricAgentDto;
  onClose: () => void;
  onSave: (id: string, input: { name?: string; tags?: string[]; notes?: string | null; requireApproval?: boolean }) => Promise<void>;
}) {
  const [name, setName] = useState(agent.name);
  const [tags, setTags] = useState(agent.tags.join(', '));
  const [notes, setNotes] = useState(agent.notes ?? '');
  const [requireApproval, setRequireApproval] = useState(agent.requireApproval);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const submit = async () => {
    if (!name.trim()) { setErr('Name is required.'); return; }
    setBusy(true); setErr(null);
    try {
      await onSave(agent.id, {
        name: name.trim(),
        tags: tags.split(',').map((t) => t.trim()).filter(Boolean),
        notes: notes.trim() || null,
        requireApproval,
      });
      onClose();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Failed to save.');
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title="Edit machine"
      description="Rename, tag, and annotate this machine. Tags and notes show on its card and are searchable."
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button onClick={submit} disabled={busy}>{busy ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : null}Save</Button>
        </>
      }
    >
      {err && <div className="mb-4 text-sm rounded-md border border-destructive/40 bg-destructive/10 text-destructive px-3 py-2">{err}</div>}
      <div className="space-y-4">
        <div>
          <Label>Name</Label>
          <Input value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div>
          <Label>Tags</Label>
          <Input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="prod, aws, us-east-1" />
          <p className="mt-1 text-xs text-muted-foreground">Comma-separated. Shown as chips; used by search.</p>
        </div>
        <div>
          <Label>Notes</Label>
          <textarea
            className="mt-1 w-full h-24 rounded-md border border-input bg-background/60 px-2 py-1.5 text-sm"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="e.g. AWS bastion — reboot only during the maintenance window."
          />
        </div>
        <div className="rounded-md border border-border/60 p-3">
          <label className="flex items-start gap-2 text-sm cursor-pointer">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={requireApproval}
              onChange={(e) => setRequireApproval(e.target.checked)}
            />
            <span>
              <span className="inline-flex items-center gap-1 font-medium"><ShieldCheck className="h-3.5 w-3.5 text-amber-400" /> Require approval (four-eyes)</span>
              <span className="block text-xs text-muted-foreground">Every SSH/RDP/VNC/Web session through this {agent.mode === 'waypoint' ? 'Waypoint' : 'machine'} must be approved by another user (with the approve permission) before it opens.</span>
            </span>
          </label>
        </div>
      </div>
    </Dialog>
  );
}

const DEFAULT_PORT: Record<string, number> = { ssh: 22, rdp: 3389, vnc: 5900 };

function RoutesDialog({
  agent,
  onClose,
  onChanged,
}: {
  agent: FabricAgentDto;
  onClose: () => void;
  onChanged: (updated: FabricAgentDto) => void;
}) {
  const blank = { kind: 'ssh', host: '', port: 22, label: '', group: '', secretRef: '', webUrl: '', webIgnoreCertErrors: false, webAutofill: 'manual' };
  const [form, setForm] = useState<{ kind: string; host: string; port: number; label: string; group: string; secretRef: string; webUrl: string; webIgnoreCertErrors: boolean; webAutofill: string }>(blank);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [creds, setCreds] = useState<{ key: string; label: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [egress, setEgress] = useState(agent.egressCidrs.join(', '));
  const [egressBusy, setEgressBusy] = useState(false);

  const saveEgress = async () => {
    setEgressBusy(true); setErr(null);
    try {
      const list = egress.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
      const updated = await api.patch<FabricAgentDto>(`/api/fabric/agents/${agent.id}`, { egressCidrs: list });
      onChanged(updated);
      setEgress(updated.egressCidrs.join(', '));
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Failed to save egress ranges.');
    } finally {
      setEgressBusy(false);
    }
  };

  // Vault credentials for the selected protocol (server-injected at session time).
  useEffect(() => {
    let live = true;
    api
      .get<{ key: string; label: string }[]>(`/api/fabric/credentials?kind=${form.kind}`)
      .then((c) => { if (live) setCreds(c); })
      .catch(() => { if (live) setCreds([]); });
    return () => { live = false; };
  }, [form.kind]);

  // Inline "＋ New credential" for web routes — no connect step to save through, so
  // create the vault web credential here, then attach it to this route.
  const [newCred, setNewCred] = useState({ open: false, name: '', username: '', password: '', totp: '' });
  const [savingCred, setSavingCred] = useState(false);
  const saveNewCred = async () => {
    setSavingCred(true); setErr(null);
    try {
      const created = await api.post<FabricCredentialOption>('/api/fabric/credentials', {
        name: newCred.name.trim(),
        username: newCred.username.trim(),
        password: newCred.password,
        totpSecret: newCred.totp.trim() || undefined,
      });
      const refreshed = await api.get<{ key: string; label: string }[]>('/api/fabric/credentials?kind=web').catch(() => creds);
      setCreds(refreshed);
      setForm((f) => ({ ...f, secretRef: created.key, webAutofill: f.webAutofill === 'off' ? 'manual' : f.webAutofill }));
      setNewCred({ open: false, name: '', username: '', password: '', totp: '' });
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Could not save the credential.');
    } finally {
      setSavingCred(false);
    }
  };

  const reset = () => { setForm(blank); setEditingId(null); setErr(null); };

  const setKind = (kind: string) =>
    setForm((f) => ({ ...f, kind, port: f.port === DEFAULT_PORT[f.kind] ? (DEFAULT_PORT[kind] ?? f.port) : f.port, secretRef: '' }));

  const save = async () => {
    const isWeb = form.kind === 'web';
    if (isWeb ? !form.webUrl.trim() : !form.host.trim()) {
      setErr(isWeb ? 'A URL is required.' : 'Host is required.');
      return;
    }
    setBusy(true); setErr(null);
    const body = isWeb
      ? {
          kind: 'web',
          webUrl: form.webUrl.trim(),
          label: form.label.trim() || undefined,
          group: form.group.trim() || undefined,
          webIgnoreCertErrors: form.webIgnoreCertErrors,
          secretRef: form.secretRef || undefined,
          webAutofill: form.webAutofill,
        }
      : {
          kind: form.kind,
          host: form.host.trim(),
          port: Number(form.port),
          label: form.label.trim() || undefined,
          group: form.group.trim() || undefined,
          secretRef: form.secretRef || undefined,
        };
    try {
      const updated = editingId
        ? await api.patch<FabricAgentDto>(`/api/fabric/agents/${agent.id}/routes/${editingId}`, body)
        : await api.post<FabricAgentDto>(`/api/fabric/agents/${agent.id}/routes`, body);
      onChanged(updated);
      reset();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Failed to save route.');
    } finally {
      setBusy(false);
    }
  };

  const edit = (t: FabricTargetDto) => {
    setEditingId(t.id);
    setErr(null);
    setForm({ kind: t.kind, host: t.host, port: t.port, label: t.label ?? '', group: t.group ?? '', secretRef: '', webUrl: t.webUrl ?? '', webIgnoreCertErrors: !!t.webIgnoreCertErrors, webAutofill: t.webAutofill ?? 'manual' });
  };

  const del = async (t: FabricTargetDto) => {
    const what = t.kind === 'web' ? t.webUrl || 'Remote Browser' : `${t.kind.toUpperCase()} ${t.host}:${t.port}`;
    if (!confirm(`Remove route ${what}?`)) return;
    setBusy(true); setErr(null);
    try {
      const updated = await api.delete<FabricAgentDto>(`/api/fabric/agents/${agent.id}/routes/${t.id}`);
      onChanged(updated);
      if (editingId === t.id) reset();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Failed to remove route.');
    } finally {
      setBusy(false);
    }
  };

  const items = [...agent.targets].sort(compareRoutes);

  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      title={`Routes — ${agent.name}`}
      description="Hosts on this Waypoint's network — SSH/RDP/VNC sessions or a Remote Browser — all tunnelled through the Waypoint."
      footer={<Button onClick={onClose}>Done</Button>}
    >
      {err && <div className="mb-3 text-sm rounded-md border border-destructive/40 bg-destructive/10 text-destructive px-3 py-2">{err}</div>}

      <div className="mb-4 rounded-md border border-border/60 p-3">
        <Label className="text-xs">Ad-hoc egress ranges</Label>
        <p className="mb-1.5 text-[0.7rem] text-muted-foreground">
          CIDR ranges (or bare IPs) this Waypoint may reach for ad-hoc connections — a host you did not save as a route. Leave empty to allow only the curated items above.
        </p>
        <div className="flex items-center gap-2">
          <Input value={egress} onChange={(e) => setEgress(e.target.value)} placeholder="10.20.0.0/24, 192.168.50.10" className="font-mono text-xs" />
          <Button variant="outline" onClick={saveEgress} disabled={egressBusy}>
            {egressBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Save'}
          </Button>
        </div>
      </div>

      <div className="space-y-1.5 mb-4 max-h-64 overflow-auto">
        {items.length === 0 ? (
          <p className="text-sm text-muted-foreground">No routes yet. Add one below.</p>
        ) : (
          items.map((t) => (
            <div key={t.id} className={`flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-sm ${editingId === t.id ? 'border-primary bg-primary/5' : 'border-border/60'}`}>
              <span className="inline-flex items-center gap-1 rounded bg-muted/50 px-1.5 py-0.5 text-[0.65rem] font-medium uppercase">
                {t.kind === 'rdp' ? <MonitorSmartphone className="h-3 w-3" /> : t.kind === 'vnc' ? <Monitor className="h-3 w-3" /> : t.kind === 'web' ? <Globe className="h-3 w-3" /> : <Terminal className="h-3 w-3" />}
                {t.kind}
              </span>
              <span className="font-mono text-xs truncate max-w-[16rem]">{t.kind === 'web' ? t.webUrl : `${t.host}:${t.port}`}</span>
              {t.label && <span className="text-muted-foreground truncate">{t.label}</span>}
              {t.group && <span className="rounded bg-secondary/20 px-1.5 py-0.5 text-[0.6rem] text-secondary-foreground/80">{t.group}</span>}
              {t.hasCredential && <span title="Vault credential attached"><KeyRound className="h-3 w-3 text-primary/70" /></span>}
              <div className="ml-auto flex items-center gap-0.5">
                <Button variant="ghost" size="icon" className="h-7 w-7" title="Edit" onClick={() => edit(t)}><Pencil className="h-3.5 w-3.5" /></Button>
                <Button variant="ghost" size="icon" className="h-7 w-7" title="Remove" onClick={() => del(t)} disabled={busy}><Trash2 className="h-3.5 w-3.5 text-destructive/80" /></Button>
              </div>
            </div>
          ))
        )}
      </div>

      <div className="rounded-md border border-border/60 p-3 space-y-3">
        <div className="text-xs font-medium text-muted-foreground">{editingId ? 'Edit route' : 'Add a route'}</div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <div>
            <Label className="text-xs">Protocol</Label>
            <select className={selectCls} value={form.kind} onChange={(e) => setKind(e.target.value)}>
              <option value="ssh">SSH</option>
              <option value="rdp">RDP</option>
              <option value="vnc">VNC</option>
              <option value="web">Web</option>
            </select>
          </div>
          {form.kind === 'web' ? (
            <>
              <div className="col-span-2 sm:col-span-3">
                <Label className="text-xs">URL</Label>
                <Input value={form.webUrl} onChange={(e) => setForm((f) => ({ ...f, webUrl: e.target.value }))} placeholder="https://10.20.0.5" />
              </div>
              <label className="col-span-2 sm:col-span-3 flex items-start gap-2 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={form.webIgnoreCertErrors}
                  onChange={(e) => setForm((f) => ({ ...f, webIgnoreCertErrors: e.target.checked }))}
                />
                <span>Ignore TLS certificate errors for this route (self-signed internal sites, e.g. a Proxmox host). Applies to this route only.</span>
              </label>
              <div className="col-span-2">
                <div className="flex items-center justify-between">
                  <Label className="text-xs">Web credential (optional)</Label>
                  <button type="button" className="text-[0.7rem] text-primary hover:underline" onClick={() => setNewCred((n) => ({ ...n, open: !n.open }))}>
                    {newCred.open ? 'Cancel' : '+ New credential'}
                  </button>
                </div>
                <select className={selectCls} value={form.secretRef} onChange={(e) => setForm((f) => ({ ...f, secretRef: e.target.value }))}>
                  <option value="">None</option>
                  {creds.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
                </select>
                {newCred.open && (
                  <div className="mt-2 rounded-md border border-border/60 p-3 space-y-2">
                    <p className="text-[0.7rem] text-muted-foreground">Saved to the vault (as a reusable <span className="font-mono">web</span> credential) and attached to this route. Injected into the page per the Autofill setting.</p>
                    <div className="grid grid-cols-2 gap-2">
                      <Input placeholder="Name (e.g. switch-admin)" value={newCred.name} onChange={(e) => setNewCred((n) => ({ ...n, name: e.target.value }))} />
                      <Input placeholder="Username" value={newCred.username} onChange={(e) => setNewCred((n) => ({ ...n, username: e.target.value }))} />
                      <Input type="password" placeholder="Password" autoComplete="new-password" value={newCred.password} onChange={(e) => setNewCred((n) => ({ ...n, password: e.target.value }))} />
                      <Input placeholder="TOTP secret (optional)" value={newCred.totp} onChange={(e) => setNewCred((n) => ({ ...n, totp: e.target.value }))} />
                    </div>
                    <Button size="sm" onClick={saveNewCred} disabled={savingCred || !newCred.name.trim() || !newCred.username.trim() || !newCred.password}>
                      {savingCred ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : <Plus className="h-3.5 w-3.5 mr-1" />} Save &amp; attach
                    </Button>
                  </div>
                )}
              </div>
              <div>
                <Label className="text-xs">Autofill</Label>
                <select
                  className={selectCls}
                  value={form.webAutofill}
                  disabled={!form.secretRef}
                  onChange={(e) => setForm((f) => ({ ...f, webAutofill: e.target.value }))}
                >
                  <option value="manual">On “Inject” click</option>
                  <option value="auto">On page load</option>
                  <option value="off">Off</option>
                </select>
              </div>
            </>
          ) : (
            <>
              <div className="col-span-2">
                <Label className="text-xs">Host / IP</Label>
                <Input value={form.host} onChange={(e) => setForm((f) => ({ ...f, host: e.target.value }))} placeholder="10.20.0.15" />
              </div>
              <div>
                <Label className="text-xs">Port</Label>
                <Input type="number" value={form.port} onChange={(e) => setForm((f) => ({ ...f, port: Number(e.target.value) }))} />
              </div>
            </>
          )}
          <div className="col-span-2">
            <Label className="text-xs">Label (optional)</Label>
            <Input value={form.label} onChange={(e) => setForm((f) => ({ ...f, label: e.target.value }))} placeholder={form.kind === 'web' ? 'Switch admin' : 'DB server'} />
          </div>
          <div>
            <Label className="text-xs">Group (optional)</Label>
            <Input value={form.group} onChange={(e) => setForm((f) => ({ ...f, group: e.target.value }))} placeholder="DMZ" />
          </div>
          {form.kind !== 'web' && (
            <div>
              <Label className="text-xs">Credential</Label>
              <select className={selectCls} value={form.secretRef} onChange={(e) => setForm((f) => ({ ...f, secretRef: e.target.value }))}>
                <option value="">None (enter at connect)</option>
                {creds.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
              </select>
            </div>
          )}
        </div>
        {form.kind === 'web' && (
          <p className="text-[0.7rem] text-muted-foreground">
            Opens in an isolated remote browser streamed back over VNC — the page is fetched through the Waypoint, so it works for internal-only web UIs. Requires the Remote Browser image + Docker access on the Cerebro host (see docs).
          </p>
        )}
        <div className="flex items-center gap-2">
          <Button onClick={save} disabled={busy}>
            {busy ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : editingId ? <Check className="h-4 w-4 mr-1" /> : <Plus className="h-4 w-4 mr-1" />}
            {editingId ? 'Save changes' : 'Add route'}
          </Button>
          {editingId && <Button variant="ghost" onClick={reset} disabled={busy}>Cancel edit</Button>}
        </div>
      </div>
    </Dialog>
  );
}

function AdhocConnectDialog({
  agent,
  onClose,
  onLaunch,
}: {
  agent: FabricAgentDto;
  onClose: () => void;
  onLaunch: (
    kind: 'ssh' | 'rdp' | 'vnc',
    ticket: FabricSessionTicket,
    title: SessionTitleInput,
    win: Window | null,
    extra?: { dynamicResize?: boolean; vncCreds?: { username?: string; password?: string } },
  ) => void;
}) {
  const [kind, setKind] = useState<'ssh' | 'rdp' | 'vnc'>('ssh');
  const [host, setHost] = useState('');
  const [port, setPort] = useState(22);
  const [creds, setCreds] = useState<{ key: string; label: string }[]>([]);
  const [credSource, setCredSource] = useState('manual');
  const [username, setUsername] = useState('root');
  const [method, setMethod] = useState<'password' | 'key'>('password');
  const [password, setPassword] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [domain, setDomain] = useState('');
  const [newTab, setNewTab] = useState(prefNewTab());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);

  useEffect(() => {
    let live = true;
    api
      .get<{ key: string; label: string }[]>(`/api/fabric/credentials?kind=${kind}`)
      .then((c) => { if (live) setCreds(c); })
      .catch(() => { if (live) setCreds([]); });
    return () => { live = false; };
  }, [kind]);

  const pickKind = (k: 'ssh' | 'rdp' | 'vnc') => {
    setKind(k);
    setPort(DEFAULT_PORT[k] ?? port);
    setCredSource('manual');
    if (k === 'rdp' && username === 'root') setUsername('Administrator');
    if (k === 'ssh' && username === 'Administrator') setUsername('root');
  };

  const submit = async () => {
    setErr(null);
    if (!host.trim()) { setErr('Enter the target IP address.'); return; }
    const base: Record<string, unknown> = { host: host.trim(), port: Number(port) };
    if (credSource !== 'manual') {
      base.secretRef = credSource;
    } else if (kind === 'ssh') {
      if (!username.trim()) { setErr('A username is required.'); return; }
      if (method === 'password' ? !password : !privateKey.trim()) { setErr(method === 'password' ? 'Enter a password.' : 'Paste a private key.'); return; }
      Object.assign(base, method === 'password'
        ? { username: username.trim(), password }
        : { username: username.trim(), privateKey, passphrase: passphrase || undefined });
    } else if (kind === 'rdp') {
      if (!username.trim() || !password) { setErr('RDP needs a username and password.'); return; }
      Object.assign(base, { username: username.trim(), password, domain: domain.trim() || undefined });
    } else {
      // VNC — password optional (noVNC prompts if omitted).
      if (password) base.password = password;
      if (username.trim()) base.username = username.trim();
    }
    const win = newTab ? window.open('about:blank', '_blank') : null;
    setBusy(true);
    try {
      const title: SessionTitle = { name: host.trim(), addr: `:${port}`, via: agent.name, note: 'ad-hoc' };
      if (kind === 'vnc') {
        const resp = await api.post<FabricVncSessionTicket | FabricApprovalPending>(`/api/fabric/agents/${agent.id}/adhoc/vnc-session`, base);
        const ticket = await awaitSession(resp, () => setWaiting(true));
        onLaunch('vnc', ticket, title, win, {
          vncCreds: ticket.username || ticket.password ? { username: ticket.username, password: ticket.password } : undefined,
        });
      } else {
        const resp = await api.post<FabricSessionTicket | FabricApprovalPending>(`/api/fabric/agents/${agent.id}/adhoc/${kind}-session`, base);
        const ticket = await awaitSession(resp, () => setWaiting(true));
        onLaunch(kind, ticket, title, win, kind === 'rdp' ? { dynamicResize: true } : undefined);
      }
      onClose();
    } catch (e) {
      win?.close();
      setErr(e instanceof ApiError ? e.message : 'Failed to open session.');
      setBusy(false);
      setWaiting(false);
    }
  };

  const hasEgress = agent.egressCidrs.length > 0;

  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      title={`Ad-hoc connect — ${agent.name}`}
      description="Connect to any in-range host on this Waypoint's network, without saving it as a route."
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button onClick={submit} disabled={busy || !hasEgress}>
            {busy ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <TerminalSquare className="h-4 w-4 mr-1" />}
            Connect
          </Button>
        </>
      }
    >
      {waiting && <WaitingApproval />}
      {err && <div className="mb-3 text-sm rounded-md border border-destructive/40 bg-destructive/10 text-destructive px-3 py-2">{err}</div>}
      {!hasEgress ? (
        <p className="text-sm text-muted-foreground">
          This Waypoint has no egress ranges yet. Add allowed CIDR ranges in its
          <Waypoints className="inline h-3 w-3 mx-1" /> routes panel before making ad-hoc connections.
        </p>
      ) : (
        <div className="space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <div>
              <Label className="text-xs">Protocol</Label>
              <select className={selectCls} value={kind} onChange={(e) => pickKind(e.target.value as 'ssh' | 'rdp' | 'vnc')}>
                <option value="ssh">SSH</option>
                <option value="rdp">RDP</option>
                <option value="vnc">VNC</option>
              </select>
            </div>
            <div className="col-span-2">
              <Label className="text-xs">Target IP</Label>
              <Input value={host} onChange={(e) => setHost(e.target.value)} placeholder="10.20.0.15" autoFocus />
            </div>
            <div>
              <Label className="text-xs">Port</Label>
              <Input type="number" value={port} onChange={(e) => setPort(Number(e.target.value))} />
            </div>
          </div>

          <div>
            <Label className="text-xs">Credential</Label>
            <select className={selectCls} value={credSource} onChange={(e) => setCredSource(e.target.value)}>
              <option value="manual">Enter manually</option>
              {creds.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
            </select>
          </div>

          {credSource === 'manual' && (
            <div className="grid grid-cols-2 gap-2">
              {kind !== 'vnc' && (
                <div>
                  <Label className="text-xs">Username</Label>
                  <Input value={username} onChange={(e) => setUsername(e.target.value)} />
                </div>
              )}
              {kind === 'rdp' && (
                <div>
                  <Label className="text-xs">Domain (optional)</Label>
                  <Input value={domain} onChange={(e) => setDomain(e.target.value)} />
                </div>
              )}
              {kind === 'ssh' && (
                <div>
                  <Label className="text-xs">Auth</Label>
                  <select className={selectCls} value={method} onChange={(e) => setMethod(e.target.value as 'password' | 'key')}>
                    <option value="password">Password</option>
                    <option value="key">Private key</option>
                  </select>
                </div>
              )}
              {(kind !== 'ssh' || method === 'password') && (
                <div className={kind === 'vnc' ? 'col-span-2' : ''}>
                  <Label className="text-xs">Password{kind === 'vnc' ? ' (optional)' : ''}</Label>
                  <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
                </div>
              )}
              {kind === 'ssh' && method === 'key' && (
                <>
                  <div className="col-span-2">
                    <Label className="text-xs">Private key</Label>
                    <textarea className="mt-1 w-full h-20 rounded-md border border-input bg-background/60 px-2 py-1.5 text-xs font-mono" value={privateKey} onChange={(e) => setPrivateKey(e.target.value)} placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" />
                  </div>
                  <div>
                    <Label className="text-xs">Passphrase (optional)</Label>
                    <Input type="password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />
                  </div>
                </>
              )}
            </div>
          )}

          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input type="checkbox" checked={newTab} onChange={(e) => setNewTab(e.target.checked)} /> Open in a new browser tab
          </label>
          <p className="text-[0.7rem] text-muted-foreground">Allowed ranges: <span className="font-mono">{agent.egressCidrs.join(', ')}</span></p>
        </div>
      )}
    </Dialog>
  );
}

function ApprovalsDialog({
  onClose,
  onCountChange,
}: {
  onClose: () => void;
  onCountChange: (n: number) => void;
}) {
  const [items, setItems] = useState<FabricApprovalDto[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = async () => {
    try {
      const list = await api.get<FabricApprovalDto[]>('/api/fabric/approvals');
      setItems(list);
      onCountChange(list.length);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Failed to load approvals.');
    }
  };
  useEffect(() => {
    load();
    const id = setInterval(load, 4000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const decide = async (id: string, action: 'approve' | 'deny') => {
    setBusy(id); setErr(null);
    try {
      await api.post(`/api/fabric/approvals/${id}/${action}`);
      await load();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : `Failed to ${action}.`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      title="Session approvals"
      description="Requests waiting for four-eyes approval. Approving mints the session for the requester; denying rejects it."
      footer={<Button onClick={onClose}>Close</Button>}
    >
      {err && <div className="mb-3 text-sm rounded-md border border-destructive/40 bg-destructive/10 text-destructive px-3 py-2">{err}</div>}
      {items === null ? (
        <div className="flex items-center gap-2 text-muted-foreground text-sm"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</div>
      ) : items.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">No pending requests.</p>
      ) : (
        <div className="space-y-2">
          {items.map((a) => (
            <div key={a.id} className="flex items-center gap-3 rounded-md border border-border/60 px-3 py-2">
              <span className="inline-flex items-center gap-1 rounded bg-muted/50 px-1.5 py-0.5 text-[0.65rem] font-medium uppercase">
                {a.kind === 'rdp' ? <MonitorSmartphone className="h-3 w-3" /> : a.kind === 'vnc' ? <Monitor className="h-3 w-3" /> : a.kind === 'web' ? <Globe className="h-3 w-3" /> : <Terminal className="h-3 w-3" />}
                {a.kind}
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-sm truncate"><span className="font-medium">{a.requesterEmail || 'An operator'}</span> → <span className="font-mono text-xs">{a.target}</span></div>
                <div className="text-xs text-muted-foreground truncate">via {a.agentName} · {relTime(a.createdAt)}</div>
              </div>
              <Button size="sm" variant="outline" disabled={!!busy} onClick={() => decide(a.id, 'deny')}>Deny</Button>
              <Button size="sm" disabled={!!busy} onClick={() => decide(a.id, 'approve')}>
                {busy === a.id ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Approve'}
              </Button>
            </div>
          ))}
        </div>
      )}
    </Dialog>
  );
}

interface RemoteBrowserCfg {
  stored: { image?: string; geometry?: string; network?: string; callbackHost?: string };
  effective: { image: string; geometry: string; network?: string; callbackHost?: string };
  detected: { network?: string; callbackHost?: string };
  env: { network?: string; callbackHost?: string; image?: string; geometry?: string };
}

/** Remote Browser settings: operator overrides on top of auto-detect + env. */
function RemoteBrowserDialog({ canManage, onClose }: { canManage: boolean; onClose: () => void }) {
  const [cfg, setCfg] = useState<RemoteBrowserCfg | null>(null);
  const [form, setForm] = useState<{ network: string; callbackHost: string; image: string; geometry: string }>({ network: '', callbackHost: '', image: '', geometry: '' });
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const apply = (c: RemoteBrowserCfg) => {
    setCfg(c);
    setForm({
      network: c.stored.network ?? '',
      callbackHost: c.stored.callbackHost ?? '',
      image: c.stored.image ?? '',
      geometry: c.stored.geometry ?? '',
    });
  };
  useEffect(() => {
    api.get<RemoteBrowserCfg>('/api/fabric/remote-browser/config').then(apply).catch((e) => setErr(e instanceof ApiError ? e.message : 'Failed to load config.'));
  }, []);

  const save = async () => {
    setBusy(true); setErr(null); setSaved(false);
    try {
      const c = await api.post<RemoteBrowserCfg>('/api/fabric/remote-browser/config', form);
      apply(c); setSaved(true);
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Failed to save.'); }
    finally { setBusy(false); }
  };

  // What a blank field falls through to (env, else auto-detected), shown as the placeholder.
  const fallback = (key: 'network' | 'callbackHost' | 'image' | 'geometry'): string => {
    const env = cfg?.env[key];
    const det = key === 'network' || key === 'callbackHost' ? cfg?.detected[key] : undefined;
    const def = key === 'image' ? 'cerebro-remote-browser:latest' : key === 'geometry' ? '1280x800' : undefined;
    return env ? `${env} (from env)` : det ? `${det} (auto-detected)` : def ? `${def} (default)` : 'auto';
  };

  const Field = ({ label, k, help }: { label: string; k: 'network' | 'callbackHost' | 'image' | 'geometry'; help: string }) => (
    <div className="space-y-1">
      <Label className="text-xs">{label}</Label>
      <Input
        value={form[k]}
        disabled={!canManage}
        placeholder={fallback(k)}
        onChange={(e) => { setForm((f) => ({ ...f, [k]: e.target.value })); setSaved(false); }}
      />
      <p className="text-[0.7rem] text-muted-foreground">{help}</p>
    </div>
  );

  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      title="Remote Browser settings"
      description="Overrides for the ephemeral browser containers. Leave a field blank to use the env var, else the auto-detected value."
      footer={
        <div className="flex items-center gap-2">
          {saved && <span className="text-xs text-emerald-400">Saved.</span>}
          <Button variant="outline" onClick={onClose}>Close</Button>
          {canManage && <Button onClick={save} disabled={busy || !cfg}>{busy ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : null} Save</Button>}
        </div>
      }
    >
      {err && <div className="mb-4 text-sm rounded-md border border-destructive/40 bg-destructive/10 text-destructive px-3 py-2">{err}</div>}
      {!cfg ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</div>
      ) : (
        <div className="space-y-4">
          <div className="rounded-md border border-border/60 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
            In effect now — network <span className="font-mono text-foreground">{cfg.effective.network ?? '—'}</span>,
            callback <span className="font-mono text-foreground">{cfg.effective.callbackHost ?? '—'}</span>,
            image <span className="font-mono text-foreground">{cfg.effective.image}</span>,
            geometry <span className="font-mono text-foreground">{cfg.effective.geometry}</span>.
          </div>
          <Field label="Docker network" k="network" help="Network the browser container joins so it can reach Cerebro (and vice-versa). Blank = the app's own network." />
          <Field label="Callback host" k="callbackHost" help="Hostname the browser dials back to reach Cerebro. Blank = the app's container name." />
          <Field label="Image" k="image" help="Remote Browser image tag. Blank = cerebro-remote-browser:latest (auto-built if missing)." />
          <Field label="Geometry" k="geometry" help="Browser resolution, e.g. 1280x800." />
          <p className="text-[0.7rem] text-muted-foreground">Ignoring TLS certificate errors is now set <span className="text-foreground">per route</span> (on the web route itself), so it never weakens other sessions.</p>
          <p className="text-[0.7rem] text-muted-foreground">Precedence: this form → environment variable → auto-detected → default. Set these only for a non-standard setup (e.g. a remote Docker endpoint).</p>
        </div>
      )}
    </Dialog>
  );
}

interface SigningStatus {
  enabled: boolean;
  mode?: 'vault' | 'offline';
  publicKey?: string;
  fingerprint?: string;
  createdAt?: string;
}

/** Agent-update signing: generate the key, show its fingerprint, explain rollout. */
function UpdateSigningDialog({ canManage, onClose }: { canManage: boolean; onClose: () => void }) {
  const [status, setStatus] = useState<SigningStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const load = () => api.get<SigningStatus>('/api/fabric/update-signing').then(setStatus).catch((e) => setErr(e instanceof ApiError ? e.message : 'Failed to load signing status.'));
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  const enable = async (regenerate = false) => {
    if (regenerate && !confirm('Rotate the signing key? Agents that already pinned the old key will REFUSE updates until they are re-enrolled (uninstall + reinstall). Only do this if the key was exposed.')) return;
    setBusy(true); setErr(null);
    try { setStatus(await api.post<SigningStatus>('/api/fabric/update-signing/enable', { regenerate })); }
    catch (e) { setErr(e instanceof ApiError ? e.message : 'Failed to generate the signing key.'); }
    finally { setBusy(false); }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      title="Agent update signing"
      description="Sign agent auto-updates so an agent only installs a binary signed by a key it pinned at enrollment."
      footer={<Button onClick={onClose}>Done</Button>}
    >
      {err && <div className="mb-4 text-sm rounded-md border border-destructive/40 bg-destructive/10 text-destructive px-3 py-2">{err}</div>}
      {!status ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</div>
      ) : !status.enabled ? (
        <div className="space-y-3 text-sm">
          <p className="text-muted-foreground">
            Agent auto-update is currently <span className="text-foreground">unsigned</span> — an agent installs whatever
            binary the server serves. Turning this on generates an ed25519 signing key (sealed in the vault). Each agent
            <span className="italic"> pins</span> the public key the next time it checks in, and from then on refuses any
            update whose signature doesn't verify — so a tampered or MITM'd binary can't be pushed to your fleet.
          </p>
          {canManage ? (
            <Button onClick={() => enable(false)} disabled={busy}>
              {busy ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <KeyRound className="h-4 w-4 mr-1" />} Generate signing key
            </Button>
          ) : <p className="text-muted-foreground">You need the manage permission to enable this.</p>}
        </div>
      ) : (
        <div className="space-y-4 text-sm">
          <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-emerald-300/90 flex items-center gap-2">
            <ShieldCheck className="h-4 w-4" /> Update signing is <span className="font-medium">on</span> ({status.mode === 'offline' ? 'offline key' : 'vault key'}).
          </div>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
            <dt className="text-muted-foreground">Fingerprint</dt><dd className="font-mono break-all">{status.fingerprint}</dd>
            <dt className="text-muted-foreground">Created</dt><dd>{status.createdAt ? new Date(status.createdAt).toLocaleString() : '—'}</dd>
          </dl>
          <div className="rounded-md border border-border/60 bg-muted/30 px-3 py-2 text-muted-foreground space-y-1.5">
            <p><span className="text-foreground font-medium">Rollout:</span> each agent pins this key the next time it checks in. New updates are then verified automatically — no per-box action needed.</p>
            <p><span className="text-foreground font-medium">Backup:</span> the private key lives in the vault, so it's included in your passphrase-encrypted <span className="italic">system backup</span> (Settings → Backup). Keep that backup safe — it's how you restore signing after a rebuild.</p>
            <p><span className="text-foreground font-medium">If the key is lost</span> (no backup): generate a new one, then re-enroll each agent (uninstall + reinstall) so it pins the new key.</p>
          </div>
          {canManage && (
            <div className="pt-1">
              <Button variant="outline" onClick={() => enable(true)} disabled={busy} className="text-amber-300 border-amber-500/40 hover:bg-amber-500/10">
                {busy ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <RefreshCw className="h-4 w-4 mr-1" />} Rotate key
              </Button>
              <p className="text-xs text-muted-foreground mt-1">Rotating invalidates the pinned key on every agent — they'll need re-enrollment. Only rotate if the key was exposed.</p>
            </div>
          )}
        </div>
      )}
    </Dialog>
  );
}

function CaDialog({ canManage, onClose }: { canManage: boolean; onClose: () => void }) {
  const [status, setStatus] = useState<CaStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const load = () => api.get<CaStatus>('/api/fabric/ca').then(setStatus).catch((e) => setErr(e instanceof ApiError ? e.message : 'Failed to load CA status.'));
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  const enable = async () => {
    setBusy(true); setErr(null);
    try { setStatus(await api.post<CaStatus>('/api/fabric/ca/enable')); }
    catch (e) { setErr(e instanceof ApiError ? e.message : 'Failed to enable the CA.'); }
    finally { setBusy(false); }
  };
  const disable = async () => {
    if (!confirm('Disable the SSH CA? New certificates can no longer be issued. Hosts keep the (now-unused) CA key until you remove it there.')) return;
    setBusy(true); setErr(null);
    try { await api.post('/api/fabric/ca/disable'); await load(); }
    catch (e) { setErr(e instanceof ApiError ? e.message : 'Failed to disable the CA.'); }
    finally { setBusy(false); }
  };
  const setAutoTrust = async (enabled: boolean) => {
    setBusy(true); setErr(null);
    try { setStatus(await api.post<CaStatus>('/api/fabric/ca/auto-trust', { enabled })); }
    catch (e) { setErr(e instanceof ApiError ? e.message : 'Failed to update auto-trust.'); }
    finally { setBusy(false); }
  };

  const Cmd = ({ text }: { text: string }) => (
    <div className="mt-1 flex items-start gap-2 rounded-md border border-input bg-background/60 p-2">
      <code className="flex-1 text-xs break-all font-mono whitespace-pre-wrap">{text}</code>
      <CopyBtn text={text} />
    </div>
  );

  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      title="SSH certificate authority"
      description="Cerebro signs short-lived SSH certificates so you connect with your own client and no per-box keys."
      footer={<Button onClick={onClose}>Done</Button>}
    >
      {err && (
        <div className="mb-4 text-sm rounded-md border border-destructive/40 bg-destructive/10 text-destructive px-3 py-2">{err}</div>
      )}
      {!status ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</div>
      ) : !status.enabled ? (
        <div className="space-y-3 text-sm">
          <p className="text-muted-foreground">
            The SSH CA is <span className="text-foreground">off</span>. Enabling it generates a CA keypair (the private
            key is sealed in the vault). You then trust its public key on each box once, and connect with{' '}
            <code>cerebro ssh --ca &lt;user&gt;@&lt;machine&gt;</code> — no keys to manage, certs expire in minutes.
          </p>
          {canManage ? (
            <Button onClick={enable} disabled={busy}>
              {busy ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <ShieldCheck className="h-4 w-4 mr-1" />} Enable SSH CA
            </Button>
          ) : (
            <p className="text-xs text-muted-foreground">An admin (fabric:manage) can enable it.</p>
          )}
        </div>
      ) : (
        <div className="space-y-4 text-sm">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span className="inline-flex items-center gap-1.5 text-emerald-400"><ShieldCheck className="h-4 w-4" /> Enabled</span>
            <span className="text-muted-foreground text-xs">Certs valid {status.ttlMinutes} min</span>
            {status.fingerprint && <span className="text-muted-foreground text-xs font-mono truncate">{status.fingerprint}</span>}
          </div>

          <label className="flex items-start gap-2 rounded-md border border-border/60 bg-muted/30 p-3 text-sm cursor-pointer">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={status.autoTrust}
              disabled={!canManage || busy}
              onChange={(e) => setAutoTrust(e.target.checked)}
            />
            <span>
              <span className="font-medium">Auto-trust new agents</span>
              <span className="block text-xs text-muted-foreground">
                Push CA trust + a host certificate to each machine automatically the first time it connects — new boxes
                are CA-ready with no clicks. Runs once per machine.
              </span>
            </span>
          </label>

          <div>
            <p className="font-medium">CA public key</p>
            <Cmd text={status.publicKey ?? ''} />
          </div>
          <div>
            <p className="font-medium">1. Trust it on each Linux/macOS box (run there once)</p>
            <Cmd text={status.hostSetupLinux ?? ''} />
          </div>
          <div>
            <p className="font-medium">Windows host (elevated PowerShell)</p>
            <Cmd text={status.hostSetupWindows ?? ''} />
          </div>
          <div>
            <p className="font-medium">2. Connect with your own client (no key setup)</p>
            <Cmd text={`cerebro ssh --ca <user>@<machine>`} />
            <p className="text-muted-foreground text-xs mt-1">
              Generates an ephemeral key, gets a {status.ttlMinutes}-minute cert signed, and launches your <code>ssh</code>.
            </p>
          </div>
          <div>
            <p className="font-medium">Host verification (no TOFU prompts)</p>
            <p className="text-muted-foreground text-xs mb-1">
              Using the per-host <span className="text-foreground">Trust CA</span> button (shield icon on an online agent)
              also signs that box's host key, so clients verify it via the CA. <code>cerebro ssh --ca</code> trusts host
              certs automatically; to verify from a raw <code>ssh</code>, add this to your <code>known_hosts</code>:
            </p>
            <Cmd text={status.clientTrustLine ?? ''} />
          </div>

          {canManage && (
            <div className="pt-2 border-t border-border/50">
              <Button variant="outline" onClick={disable} disabled={busy} className="text-destructive">
                Disable SSH CA
              </Button>
            </div>
          )}
        </div>
      )}
    </Dialog>
  );
}

function CliDialog({ onClose }: { onClose: () => void }) {
  const origin = location.origin;
  const isWin = /Windows/i.test(navigator.userAgent);
  const isMac = /Mac/i.test(navigator.userAgent);
  const os = isWin ? 'windows' : isMac ? 'darwin' : 'linux';
  const arch = isMac ? 'arm64' : 'amd64';

  const download = isWin
    ? `iwr "${origin}/api/fabric/cli/binary?os=windows&arch=amd64" -OutFile cerebro.exe`
    : `curl -fsSL "${origin}/api/fabric/cli/binary?os=${os}&arch=${arch}" -o cerebro && chmod +x cerebro && sudo mv cerebro /usr/local/bin/`;
  const configure = isWin
    ? `$env:CEREBRO_URL='${origin}'; $env:CEREBRO_TOKEN='cbro_your_token'`
    : `export CEREBRO_URL=${origin}\nexport CEREBRO_TOKEN=cbro_your_token`;

  const Cmd = ({ text }: { text: string }) => (
    <div className="mt-1 flex items-start gap-2 rounded-md border border-input bg-background/60 p-2">
      <code className="flex-1 text-xs break-all font-mono whitespace-pre-wrap">{text}</code>
      <CopyBtn text={text} />
    </div>
  );

  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      title="Command-line access"
      description="Use your own ssh / scp / mstsc through the tunnel — the box still needs no inbound rule."
      footer={<Button onClick={onClose}>Done</Button>}
    >
      <div className="space-y-4 text-sm">
        <div>
          <p className="font-medium">1. Create an API token</p>
          <p className="text-muted-foreground text-xs mt-0.5">
            In <a href="/settings/api-tokens" className="text-primary hover:underline">Settings → API Tokens</a>, create
            a token with the <code>fabric:read</code> and <code>fabric:connect</code> scopes.
          </p>
        </div>
        <div>
          <p className="font-medium">2. Install the CLI ({os}/{arch})</p>
          <Cmd text={download} />
        </div>
        <div>
          <p className="font-medium">3. Point it at Cerebro</p>
          <Cmd text={configure} />
        </div>
        <div>
          <p className="font-medium">4. Connect</p>
          <Cmd text={`cerebro ls\ncerebro access <machine> ssh    # local port for any client\ncerebro access <machine> rdp`} />
          <p className="text-muted-foreground text-xs mt-1">
            Prints a local address + connect hint, then forwards until Ctrl+C.
          </p>
        </div>
        <div>
          <p className="font-medium">Bring your own SSH client</p>
          <Cmd text={`cerebro ssh <user>@<machine>`} />
          <p className="text-muted-foreground text-xs mt-1">
            Launches your own <code>ssh</code> (your keys, agent forwarding) through the tunnel. Or wire it into{' '}
            <code>~/.ssh/config</code> once for plain <code>ssh</code>/<code>scp</code>/<code>sftp</code>:
          </p>
          <Cmd text={`Host <machine>.fabric\n    ProxyCommand cerebro proxy <machine>\n    User <user>`} />
          <p className="text-muted-foreground text-xs mt-1">
            Then just <code>ssh &lt;machine&gt;.fabric</code>.
          </p>
        </div>
      </div>
    </Dialog>
  );
}

type SaveScope = 'machine' | 'reusable';

/**
 * Shared "save this credential" control for the connect dialogs. The scope is an
 * explicit choice — "this machine" (attaches to the target, shows the key icon on
 * its chip) vs "reusable" (a named vault credential offered for every machine) —
 * so naming a credential can't silently change where it's stored.
 */
function SaveCredentialFields({
  save,
  setSave,
  scope,
  setScope,
  saveAs,
  setSaveAs,
  idPrefix,
}: {
  save: boolean;
  setSave: (v: boolean) => void;
  scope: SaveScope;
  setScope: (v: SaveScope) => void;
  saveAs: string;
  setSaveAs: (v: string) => void;
  idPrefix: string;
}) {
  return (
    <div className="space-y-1.5">
      <label className="flex items-center gap-2 text-sm cursor-pointer">
        <input type="checkbox" checked={save} onChange={(e) => setSave(e.target.checked)} />
        Save this credential to the vault
      </label>
      {save && (
        <div className="ml-6 space-y-1.5 text-sm">
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="radio" name={`${idPrefix}-scope`} checked={scope === 'machine'} onChange={() => setScope('machine')} />
            For this machine only
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="radio" name={`${idPrefix}-scope`} checked={scope === 'reusable'} onChange={() => setScope('reusable')} />
            Reusable (shows in the picker for every machine)
          </label>
          {scope === 'reusable' && (
            <Input value={saveAs} onChange={(e) => setSaveAs(e.target.value)} placeholder="Credential name" />
          )}
        </div>
      )}
    </div>
  );
}

function SshConnectDialog({
  agent,
  target,
  canManage,
  onClose,
  onConnected,
  onChanged,
}: {
  agent: FabricAgentDto;
  target: FabricTargetDto;
  canManage: boolean;
  onClose: () => void;
  onConnected: (ticket: FabricSessionTicket, win: Window | null) => void;
  onChanged: () => void;
}) {
  const ownKey = `fabric/${agent.id}/${target.id}`;
  const [savedExists, setSavedExists] = useState(target.hasCredential);
  const [pinnedExists, setPinnedExists] = useState(target.hostKeyPinned);
  const [credOptions, setCredOptions] = useState<{ key: string; label: string }[]>([]);
  const [credSource, setCredSource] = useState(target.hasCredential ? ownKey : 'manual');
  const [username, setUsername] = useState('root');
  const [method, setMethod] = useState<'password' | 'key'>('password');
  const [password, setPassword] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [save, setSave] = useState(false);
  const [saveAs, setSaveAs] = useState('');
  const [saveScope, setSaveScope] = useState<SaveScope>('machine');
  const [newTab, setNewTab] = useState(prefNewTab());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const isManual = credSource === 'manual';

  useEffect(() => {
    api
      .get<{ key: string; label: string }[]>('/api/fabric/credentials?kind=ssh')
      .then((list) => setCredOptions(list.filter((c) => c.key !== ownKey)))
      .catch(() => setCredOptions([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submit = async () => {
    setErr(null);
    let body: FabricSshConnectInput;
    if (!isManual) {
      body = { secretRef: credSource };
    } else {
      if (!username.trim()) {
        setErr('A username is required.');
        return;
      }
      if (method === 'password' ? !password : !privateKey.trim()) {
        setErr(method === 'password' ? 'Enter a password.' : 'Paste a private key.');
        return;
      }
      const saving = save && canManage;
      body =
        method === 'password'
          ? { username: username.trim(), password, save: saving, saveAs: saveScope === 'reusable' ? saveAs.trim() || undefined : undefined }
          : { username: username.trim(), privateKey, passphrase: passphrase || undefined, save: saving, saveAs: saveScope === 'reusable' ? saveAs.trim() || undefined : undefined };
    }
    // Open the tab now (still inside the click) so popup blockers allow it.
    const win = newTab ? window.open('about:blank', '_blank') : null;
    setBusy(true);
    try {
      const resp = await api.post<FabricSessionTicket | FabricApprovalPending>(
        `/api/fabric/agents/${agent.id}/targets/${target.id}/session`,
        body,
      );
      const ticket = await awaitSession(resp, () => setWaiting(true));
      if (isManual && save && canManage) onChanged();
      onConnected(ticket, win);
    } catch (e) {
      win?.close();
      setErr(e instanceof ApiError ? e.message : 'Failed to open session.');
      setBusy(false);
      setWaiting(false);
    }
  };

  const forget = async () => {
    if (!confirm('Forget the saved credential for this target?')) return;
    try {
      await api.delete(`/api/fabric/agents/${agent.id}/targets/${target.id}/credential`);
      setSavedExists(false);
      if (credSource === ownKey) setCredSource('manual');
      onChanged();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Failed to remove credential.');
    }
  };

  const resetHostKey = async () => {
    if (!confirm('Reset the pinned host key? The next connection will trust and re-pin the host.')) return;
    try {
      await api.delete(`/api/fabric/agents/${agent.id}/targets/${target.id}/hostkey`);
      setPinnedExists(false);
      onChanged();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Failed to reset host key.');
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={`SSH · ${agent.name}`}
      description={`Connect to ${target.host}:${target.port} through the tunnel.`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button onClick={submit} disabled={busy}>
            {busy ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <TerminalSquare className="h-4 w-4 mr-1" />}
            Connect
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {waiting && <WaitingApproval />}
        {err && <p className="text-sm text-destructive">{err}</p>}

        <div>
          <Label htmlFor="ssh-cred">Credential</Label>
          <select id="ssh-cred" className={selectCls} value={credSource} onChange={(e) => setCredSource(e.target.value)}>
            {savedExists && <option value={ownKey}>Saved for this machine</option>}
            {credOptions.map((c) => (
              <option key={c.key} value={c.key}>
                {c.label} (vault)
              </option>
            ))}
            <option value="manual">Enter manually…</option>
          </select>
          {savedExists && canManage && (
            <button type="button" onClick={forget} className="mt-1 text-xs text-destructive hover:underline">
              Forget this machine's saved credential
            </button>
          )}
        </div>

        {pinnedExists && canManage && (
          <p className="text-xs text-muted-foreground">
            Host key pinned.{' '}
            <button type="button" onClick={resetHostKey} className="text-destructive hover:underline">
              Reset
            </button>{' '}
            if this host was rebuilt.
          </p>
        )}

        {isManual && (
          <>
            <div>
              <Label htmlFor="ssh-user">Username</Label>
              <Input id="ssh-user" value={username} onChange={(e) => setUsername(e.target.value)} autoFocus />
            </div>
            <div>
              <Label htmlFor="ssh-method">Authentication</Label>
              <select
                id="ssh-method"
                className={selectCls}
                value={method}
                onChange={(e) => setMethod(e.target.value as 'password' | 'key')}
              >
                <option value="password">Password</option>
                <option value="key">Private key</option>
              </select>
            </div>
            {method === 'password' ? (
              <div>
                <Label htmlFor="ssh-pass">Password</Label>
                <Input id="ssh-pass" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
              </div>
            ) : (
              <>
                <div>
                  <Label htmlFor="ssh-key">Private key (PEM)</Label>
                  <textarea
                    id="ssh-key"
                    className="mt-1 w-full h-28 rounded-md border border-input bg-background/60 px-2 py-1 text-xs font-mono"
                    value={privateKey}
                    onChange={(e) => setPrivateKey(e.target.value)}
                    placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                  />
                </div>
                <div>
                  <Label htmlFor="ssh-phrase">Key passphrase (optional)</Label>
                  <Input id="ssh-phrase" type="password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />
                </div>
              </>
            )}
            {canManage && (
              <SaveCredentialFields
                save={save} setSave={setSave}
                scope={saveScope} setScope={setSaveScope}
                saveAs={saveAs} setSaveAs={setSaveAs}
                idPrefix="ssh"
              />
            )}
          </>
        )}

        <label className="flex items-center gap-2 text-sm cursor-pointer pt-1 border-t border-border/50">
          <input
            type="checkbox"
            checked={newTab}
            onChange={(e) => {
              setNewTab(e.target.checked);
              setPrefNewTab(e.target.checked);
            }}
          />
          Open in a new browser tab
        </label>
      </div>
    </Dialog>
  );
}

/**
 * What a session tab/overlay is connected to, kept structured so the header can
 * give each part its own treatment: the endpoint's name leads, the address is
 * secondary, and a Waypoint hop gets its own chip instead of reading like the
 * destination. A plain string is still accepted (older handoffs).
 */
export interface SessionTitle {
  /** The endpoint: a Waypoint route's label (or its host), else the agent's name. */
  name: string;
  /** The Waypoint the session is relayed through, when there is one. */
  via?: string | null;
  /** host:port (or URL) actually dialed; just ":port" when `name` is already the host. */
  addr?: string | null;
  /** Small trailing qualifier, e.g. "ad-hoc" or "Desktop". */
  note?: string | null;
}
export type SessionTitleInput = string | SessionTitle;

/** Title for a session to one of an agent's routes. */
export function targetSessionTitle(agent: FabricAgentDto, t: FabricTargetDto): SessionTitle {
  if (t.kind === 'web') {
    const label = t.label?.trim();
    return { name: label || t.webUrl || 'Remote Browser', via: agent.name, addr: label ? t.webUrl || null : null };
  }
  if (agent.mode === 'waypoint') {
    const label = t.label?.trim();
    return { name: label || t.host, via: agent.name, addr: label ? `${t.host}:${t.port}` : `:${t.port}` };
  }
  return { name: agent.name, addr: `${t.host}:${t.port}` };
}

/**
 * Header title for a session viewer. Also names the browser tab after the
 * endpoint ("web-01 · SSH — Cerebro") while mounted, so a row of session tabs
 * can be told apart; restores the previous title on unmount (overlay mode).
 */
function SessionHeaderTitle({ proto, icon, title }: { proto: string; icon: ReactNode; title: SessionTitleInput }) {
  const t: SessionTitle = typeof title === 'string' ? { name: title } : title;
  useEffect(() => {
    const prev = document.title;
    document.title = `${t.name}${t.note ? ` (${t.note})` : ''} · ${proto} — Cerebro`;
    return () => { document.title = prev; };
  }, [t.name, t.note, proto]);
  return (
    <span className="text-sm inline-flex items-center gap-2 min-w-0">
      {icon}
      <span className="text-muted-foreground shrink-0">{proto} ·</span>
      <span className="font-semibold truncate" title={t.name}>{t.name}</span>
      {t.addr && <span className="font-mono text-xs text-muted-foreground truncate">{t.addr}</span>}
      {t.note && <span className="text-xs text-muted-foreground shrink-0">({t.note})</span>}
      {t.via && (
        <span
          className="inline-flex shrink-0 items-center gap-1 rounded border border-primary/40 bg-primary/10 px-1.5 py-0.5 text-[0.65rem] font-medium text-primary"
          title={`Relayed through the Waypoint ${t.via}`}
        >
          <Waypoints className="h-3 w-3" /> via {t.via}
        </span>
      )}
    </span>
  );
}

export function SshTerminal({
  session,
  title,
  onClose,
  onReconnect,
  reconnect,
}: {
  session: FabricSessionTicket;
  title: SessionTitleInput;
  onClose: () => void;
  onReconnect?: () => void;
  reconnect?: () => Promise<FabricSessionTicket>;
}) {
  const screenRef = useRef<HTMLDivElement>(null);
  const [ticket, setTicket] = useState(session);
  const [status, setStatus] = useState<'connecting' | 'connected' | 'disconnected'>('connecting');
  const [wasConnected, setWasConnected] = useState(false);
  const reconnecting = useAutoReconnect(status, wasConnected, reconnect, setTicket);

  useEffect(() => {
    if (!screenRef.current) return;
    setStatus('connecting');
    const term = new XTerm({
      cursorBlink: true,
      fontSize: 14,
      fontFamily: 'ui-monospace, monospace',
      theme: { background: '#000000' },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(screenRef.current);
    fit.fit();

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}${ticket.wsPath}?token=${encodeURIComponent(ticket.token)}`;
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    const dec = new TextDecoder();
    const enc = new TextEncoder();

    const sendResize = () => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ resize: { cols: term.cols, rows: term.rows } }));
    };

    ws.onopen = () => {
      setStatus('connected');
      setWasConnected(true);
      fit.fit();
      term.focus();
      sendResize();
    };
    ws.onmessage = (ev) =>
      term.write(typeof ev.data === 'string' ? ev.data : dec.decode(ev.data as ArrayBuffer));
    ws.onclose = () => setStatus('disconnected');
    ws.onerror = () => setStatus('disconnected');

    const onData = term.onData((d) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(enc.encode(d));
    });
    const ro = new ResizeObserver(() => {
      fit.fit();
      sendResize();
    });
    ro.observe(screenRef.current);

    return () => {
      onData.dispose();
      ro.disconnect();
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      term.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticket.token]);

  return (
    <div className="fixed inset-0 z-50 bg-black flex flex-col">
      <div className="h-12 shrink-0 bg-sidebar border-b border-border flex items-center justify-between px-4">
        <SessionHeaderTitle proto="SSH" icon={<TerminalSquare className="h-4 w-4 text-primary shrink-0" />} title={title} />
        <div className="flex items-center gap-3 text-sm">
          <span
            className={`inline-flex items-center gap-1.5 ${
              status === 'connected'
                ? 'text-emerald-400'
                : status === 'connecting'
                  ? 'text-amber-400'
                  : 'text-muted-foreground'
            }`}
          >
            <span
              className={`h-2 w-2 rounded-full ${
                status === 'connected'
                  ? 'bg-emerald-400'
                  : status === 'connecting'
                    ? 'bg-amber-400 animate-pulse'
                    : 'bg-muted-foreground'
              }`}
            />
            {status === 'connected' ? 'Connected' : status === 'connecting' ? 'Connecting…' : 'Disconnected'}
          </span>
          <Button variant="ghost" size="sm" onClick={onClose}>
            <X className="h-4 w-4 mr-1" /> Close
          </Button>
        </div>
      </div>
      <div className="flex-1 relative overflow-hidden">
        <div ref={screenRef} className="w-full h-full p-2" />
        {reconnecting && <ReconnectingOverlay />}
        {status === 'disconnected' && wasConnected && !reconnecting && (
          <SessionLostOverlay onReconnect={onReconnect} onClose={onClose} />
        )}
      </div>
    </div>
  );
}

function RdpConnectDialog({
  agent,
  target,
  canManage,
  onClose,
  onConnected,
  onChanged,
}: {
  agent: FabricAgentDto;
  target: FabricTargetDto;
  canManage: boolean;
  onClose: () => void;
  onConnected: (ticket: FabricSessionTicket, win: Window | null, opts: { dynamicResize: boolean }) => void;
  onChanged: () => void;
}) {
  const ownKey = `fabric/${agent.id}/${target.id}`;
  const [savedExists, setSavedExists] = useState(target.hasCredential);
  const [credOptions, setCredOptions] = useState<{ key: string; label: string }[]>([]);
  const [credSource, setCredSource] = useState(target.hasCredential ? ownKey : 'manual');
  const [saveAs, setSaveAs] = useState('');
  const [saveScope, setSaveScope] = useState<SaveScope>('machine');
  const [username, setUsername] = useState('Administrator');
  const [password, setPassword] = useState('');
  const [domain, setDomain] = useState('');
  const [save, setSave] = useState(false);
  const [newTab, setNewTab] = useState(prefNewTab());
  const isManual = credSource === 'manual';
  // Display / session options, remembered per target in this browser.
  const prefs = useMemo(() => loadRdpPrefs(target.id), [target.id]);
  const [resolution, setResolution] = useState(prefs.resolution ?? 'fit');
  const [colorDepth, setColorDepth] = useState(prefs.colorDepth ?? '32');
  const [security, setSecurity] = useState(prefs.security ?? 'any');
  const [consoleSession, setConsoleSession] = useState(prefs.consoleSession ?? false);
  const [enableEffects, setEnableEffects] = useState(prefs.enableEffects ?? false);
  const [enableAudio, setEnableAudio] = useState(prefs.enableAudio ?? true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);

  useEffect(() => {
    api
      .get<{ key: string; label: string }[]>('/api/fabric/credentials?kind=rdp')
      .then((list) => setCredOptions(list.filter((c) => c.key !== ownKey)))
      .catch(() => setCredOptions([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const options = () => {
    // Resolution: "fit" → the current window; otherwise a fixed "WxH".
    let width: number | undefined;
    let height: number | undefined;
    if (resolution === 'fit') {
      width = Math.round(window.innerWidth);
      height = Math.max(240, Math.round(window.innerHeight - 48));
    } else {
      const [w, h] = resolution.split('x').map((n) => parseInt(n, 10));
      width = w;
      height = h;
    }
    return {
      width,
      height,
      colorDepth: parseInt(colorDepth, 10),
      security,
      consoleSession,
      enableEffects,
      disableAudio: !enableAudio,
    };
  };

  const submit = async () => {
    setErr(null);
    saveRdpPrefs(target.id, { resolution, colorDepth, security, consoleSession, enableEffects, enableAudio });
    const opts = options();
    let body: FabricRdpConnectInput;
    if (!isManual) {
      body = { secretRef: credSource, ...opts };
    } else {
      if (!username.trim()) {
        setErr('A username is required.');
        return;
      }
      if (!password) {
        setErr('A password is required.');
        return;
      }
      body = {
        username: username.trim(),
        password,
        domain: domain.trim() || undefined,
        save: save && canManage,
        saveAs: saveScope === 'reusable' ? saveAs.trim() || undefined : undefined,
        ...opts,
      };
    }
    const win = newTab ? window.open('about:blank', '_blank') : null;
    setBusy(true);
    try {
      const resp = await api.post<FabricSessionTicket | FabricApprovalPending>(
        `/api/fabric/agents/${agent.id}/targets/${target.id}/rdp-session`,
        body,
      );
      const ticket = await awaitSession(resp, () => setWaiting(true));
      if (isManual && save && canManage) onChanged();
      onConnected(ticket, win, { dynamicResize: resolution === 'fit' });
    } catch (e) {
      win?.close();
      setErr(e instanceof ApiError ? e.message : 'Failed to open session.');
      setBusy(false);
      setWaiting(false);
    }
  };

  const forget = async () => {
    if (!confirm('Forget the saved credential for this target?')) return;
    try {
      await api.delete(`/api/fabric/agents/${agent.id}/targets/${target.id}/credential`);
      setSavedExists(false);
      if (credSource === ownKey) setCredSource('manual');
      onChanged();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Failed to remove credential.');
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={`RDP · ${agent.name}`}
      description={`Connect to ${target.host}:${target.port} through the tunnel.`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button onClick={submit} disabled={busy}>
            {busy ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <MonitorSmartphone className="h-4 w-4 mr-1" />}
            Connect
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {waiting && <WaitingApproval />}
        {err && <p className="text-sm text-destructive">{err}</p>}

        <div>
          <Label htmlFor="rdp-cred">Credential</Label>
          <select id="rdp-cred" className={selectCls} value={credSource} onChange={(e) => setCredSource(e.target.value)}>
            {savedExists && <option value={ownKey}>Saved for this machine</option>}
            {credOptions.map((c) => (
              <option key={c.key} value={c.key}>
                {c.label} (vault)
              </option>
            ))}
            <option value="manual">Enter manually…</option>
          </select>
          {savedExists && canManage && (
            <button type="button" onClick={forget} className="mt-1 text-xs text-destructive hover:underline">
              Forget this machine's saved credential
            </button>
          )}
        </div>

        {isManual && (
          <>
            <div>
              <Label htmlFor="rdp-user">Username</Label>
              <Input id="rdp-user" value={username} onChange={(e) => setUsername(e.target.value)} autoFocus />
            </div>
            <div>
              <Label htmlFor="rdp-domain">Domain (optional)</Label>
              <Input id="rdp-domain" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="WORKGROUP" />
            </div>
            <div>
              <Label htmlFor="rdp-pass">Password</Label>
              <Input id="rdp-pass" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </div>
            {canManage && (
              <SaveCredentialFields
                save={save} setSave={setSave}
                scope={saveScope} setScope={setSaveScope}
                saveAs={saveAs} setSaveAs={setSaveAs}
                idPrefix="rdp"
              />
            )}
          </>
        )}

        <div className="pt-1 mt-1 border-t border-border/50 space-y-3">
          <p className="text-xs uppercase tracking-wider text-muted-foreground">Display &amp; session</p>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor="rdp-res">Resolution</Label>
              <select id="rdp-res" className={selectCls} value={resolution} onChange={(e) => setResolution(e.target.value)}>
                <option value="fit">Fit to window</option>
                <option value="1920x1080">1920 × 1080</option>
                <option value="1600x900">1600 × 900</option>
                <option value="1440x900">1440 × 900</option>
                <option value="1366x768">1366 × 768</option>
                <option value="1280x720">1280 × 720</option>
                <option value="1024x768">1024 × 768</option>
              </select>
            </div>
            <div>
              <Label htmlFor="rdp-color">Color depth</Label>
              <select id="rdp-color" className={selectCls} value={colorDepth} onChange={(e) => setColorDepth(e.target.value)}>
                <option value="32">True color (32-bit)</option>
                <option value="24">24-bit</option>
                <option value="16">High color (16-bit)</option>
                <option value="8">256 color (8-bit)</option>
              </select>
            </div>
            <div className="col-span-2">
              <Label htmlFor="rdp-sec">Security mode</Label>
              <select id="rdp-sec" className={selectCls} value={security} onChange={(e) => setSecurity(e.target.value)}>
                <option value="any">Automatic (negotiate)</option>
                <option value="nla">NLA</option>
                <option value="tls">TLS</option>
                <option value="rdp">RDP (legacy)</option>
                <option value="vmconnect">Hyper-V console</option>
              </select>
            </div>
          </div>
          <div className="space-y-1.5">
            <label className="flex items-center gap-2 text-sm cursor-pointer">
              <input type="checkbox" checked={enableAudio} onChange={(e) => setEnableAudio(e.target.checked)} /> Audio
            </label>
            <label className="flex items-center gap-2 text-sm cursor-pointer">
              <input type="checkbox" checked={enableEffects} onChange={(e) => setEnableEffects(e.target.checked)} /> Visual effects (wallpaper, themes, animations)
            </label>
            <label className="flex items-center gap-2 text-sm cursor-pointer">
              <input type="checkbox" checked={consoleSession} onChange={(e) => setConsoleSession(e.target.checked)} /> Connect to admin / console session
            </label>
            <label className="flex items-center gap-2 text-sm cursor-pointer">
              <input
                type="checkbox"
                checked={newTab}
                onChange={(e) => {
                  setNewTab(e.target.checked);
                  setPrefNewTab(e.target.checked);
                }}
              />
              Open in a new browser tab
            </label>
          </div>
        </div>
      </div>
    </Dialog>
  );
}

/**
 * Re-mint a session ticket for the same target using its saved vault credential.
 * Used for auto-reconnect after the agent's WebSocket is recycled (RDP/VNC resume
 * the same remote session; SSH gets a fresh shell). Requires a saved credential —
 * throws if the target has none (the caller then falls back to a manual reconnect).
 */
/** Ingredients to re-mint a session after a drop. `remoteBrowser` picks the
 *  Remote Browser relaunch (a fresh ephemeral container) over the saved-credential
 *  reconnect used by SSH/RDP/VNC targets. */
export interface ReconnectCtx {
  agentId: string;
  targetId: string;
  remoteBrowser?: boolean;
  /** Remote Browser screen size ("WxH") the session was opened at, reused on relaunch. */
  geometry?: string;
}

export async function reconnectSession(
  agentId: string,
  targetId: string,
  kind: 'ssh' | 'rdp' | 'vnc',
): Promise<FabricSessionTicket> {
  const endpoint = kind === 'ssh' ? 'session' : kind === 'rdp' ? 'rdp-session' : 'vnc-session';
  const resp = await api.post<FabricSessionTicket | FabricApprovalPending>(
    `/api/fabric/agents/${agentId}/targets/${targetId}/${endpoint}`,
    { useSaved: true },
  );
  return awaitSession(resp);
}

/** Re-mint a Remote Browser session: spins up a brand-new ephemeral container for
 *  the same web route (the original was torn down on disconnect, so re-attaching
 *  isn't possible — we relaunch). */
export async function reconnectRemoteBrowser(agentId: string, targetId: string, geometry?: string): Promise<FabricSessionTicket> {
  const resp = await api.post<FabricVncSessionTicket | FabricApprovalPending>(
    `/api/fabric/agents/${agentId}/targets/${targetId}/remote-browser-session`,
    geometry ? { geometry } : undefined,
  );
  return awaitSession(resp);
}

/** Build the reconnect closure for a viewer from its saved reconnect ingredients. */
export function makeReconnect(ctx: ReconnectCtx, kind: 'ssh' | 'rdp' | 'vnc'): () => Promise<FabricSessionTicket> {
  return ctx.remoteBrowser
    ? () => reconnectRemoteBrowser(ctx.agentId, ctx.targetId, ctx.geometry)
    : () => reconnectSession(ctx.agentId, ctx.targetId, kind);
}

/**
 * When a connected viewer drops and a reconnect function is available, keep
 * re-minting (with backoff) until it succeeds — the agent is usually back within
 * a few seconds. Returns whether a reconnect is currently in flight (for the
 * "Reconnecting…" overlay). On success, `applyTicket` swaps in the fresh ticket.
 */
function useAutoReconnect(
  status: 'connecting' | 'connected' | 'disconnected',
  wasConnected: boolean,
  reconnect: (() => Promise<FabricSessionTicket>) | undefined,
  applyTicket: (t: FabricSessionTicket) => void,
): boolean {
  const [reconnecting, setReconnecting] = useState(false);
  const reconnectRef = useRef(reconnect);
  reconnectRef.current = reconnect;
  const applyRef = useRef(applyTicket);
  applyRef.current = applyTicket;
  useEffect(() => {
    if (status !== 'disconnected' || !wasConnected || !reconnectRef.current) return;
    let cancelled = false;
    setReconnecting(true);
    const delays = [2000, 4000, 7000, 12000, 20000];
    void (async () => {
      for (const d of delays) {
        await new Promise((r) => setTimeout(r, d));
        if (cancelled) return;
        try {
          const fresh = await reconnectRef.current!();
          if (cancelled) return;
          setReconnecting(false);
          applyRef.current(fresh); // swaps the ticket → the viewer reconnects
          return;
        } catch {
          /* agent not back yet — retry after the next backoff */
        }
      }
      if (!cancelled) setReconnecting(false); // gave up → the manual overlay shows
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, wasConnected]);
  return reconnecting;
}

/** Shown while auto-reconnect is retrying after a mid-session drop. */
function ReconnectingOverlay() {
  return (
    <div className="absolute inset-0 z-10 grid place-items-center bg-black/70 backdrop-blur-sm">
      <div className="flex items-center gap-2 rounded-lg border border-border bg-card px-4 py-3 text-sm shadow-xl">
        <Loader2 className="h-4 w-4 animate-spin text-amber-400" /> Reconnecting…
      </div>
    </div>
  );
}

/**
 * Shown over a session viewer when it drops after having connected — the viewer
 * WebSocket closed (an agent-tunnel blip, a proxy recycling the socket, or a
 * server redeploy) — so instead of a silently frozen frame the operator gets a
 * clear "connection lost" state and, when a reconnect path is available, a
 * one-click reconnect. `description` is tailored per session kind (e.g. Remote
 * Browser relaunches a fresh container rather than re-attaching).
 */
function SessionLostOverlay({
  onReconnect,
  onClose,
  description = 'The tunnel to the agent dropped — it usually reconnects within a few seconds. Reconnect to resume the session.',
}: {
  onReconnect?: () => void;
  onClose: () => void;
  description?: string;
}) {
  return (
    <div className="absolute inset-0 z-10 grid place-items-center bg-black/70 backdrop-blur-sm">
      <div className="max-w-sm text-center rounded-lg border border-border bg-card p-5 shadow-xl">
        <WifiOff className="h-8 w-8 mx-auto mb-2 text-amber-400" />
        <p className="text-sm font-medium">Connection lost</p>
        <p className="mt-1 text-xs text-muted-foreground">{description}</p>
        <div className="mt-4 flex justify-center gap-2">
          {onReconnect && (
            <Button size="sm" onClick={onReconnect}>
              <RefreshCw className="h-4 w-4 mr-1" /> Reconnect
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={onClose}>Close</Button>
        </div>
      </div>
    </div>
  );
}

export function RdpViewer({
  session,
  title,
  dynamicResize,
  onClose,
  onReconnect,
  reconnect,
}: {
  session: FabricSessionTicket;
  title: SessionTitleInput;
  dynamicResize: boolean;
  onClose: () => void;
  onReconnect?: () => void;
  reconnect?: () => Promise<FabricSessionTicket>;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [ticket, setTicket] = useState(session);
  const [status, setStatus] = useState<'connecting' | 'connected' | 'disconnected'>('connecting');
  const [wasConnected, setWasConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reconnecting = useAutoReconnect(status, wasConnected, reconnect, setTicket);

  useEffect(() => {
    if (!hostRef.current) return;
    const host = hostRef.current;
    setStatus('connecting');
    setError(null);
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    // WebSocketTunnel appends `?<connectData>` to this URL, so keep it query-less
    // and pass the token as the connect data below (→ `…/ws?token=…`).
    const url = `${proto}//${location.host}${ticket.wsPath}`;

    const tunnel = new Guacamole.WebSocketTunnel(url);
    const client = new Guacamole.Client(tunnel);
    const displayEl = client.getDisplay().getElement();
    host.appendChild(displayEl);

    // Guacamole client states: 0 IDLE 1 CONNECTING 2 WAITING 3 CONNECTED
    // 4 DISCONNECTING 5 DISCONNECTED
    const STATE_NAMES = ['idle', 'connecting', 'waiting', 'connected', 'disconnecting', 'disconnected'];
    let everConnected = false;
    let sawError = false;
    client.onstatechange = (state: number) => {
      // eslint-disable-next-line no-console
      console.log('[RDP] client state:', state, STATE_NAMES[state] ?? '');
      if (state === 3) {
        everConnected = true;
        setWasConnected(true);
        setStatus('connected');
      } else if (state === 5) {
        setStatus('disconnected');
        // Disconnected before ever rendering, with no explicit error, almost
        // always means guacd could not reach the host or RDP was rejected.
        if (!everConnected && !sawError) {
          setError(
            'The session ended before the desktop loaded. Usually guacd could not reach the host through the tunnel, or RDP was rejected (credentials / NLA / certificate). Check the guacd container logs.',
          );
        }
      }
    };
    const onGuacError = (s: { code?: number; message?: string }, where: string) => {
      sawError = true;
      // eslint-disable-next-line no-console
      console.error(`[RDP] ${where} error:`, s?.code, s?.message);
      setError(s?.message ? `${s.message}${s.code != null ? ` (code ${s.code})` : ''}` : `RDP ${where} error (code ${s?.code ?? '?'}).`);
      setStatus('disconnected');
    };
    client.onerror = (s) => onGuacError(s, 'client');
    (tunnel as unknown as { onerror?: (s: { code?: number; message?: string }) => void }).onerror = (s) =>
      onGuacError(s, 'tunnel');

    const sendSize = () => {
      const w = Math.max(640, Math.floor(host.clientWidth));
      const h = Math.max(480, Math.floor(host.clientHeight));
      try {
        client.sendSize(w, h);
      } catch {
        /* not connected yet */
      }
    };

    client.connect(`token=${encodeURIComponent(ticket.token)}`);

    // Mouse
    const mouse = new Guacamole.Mouse(displayEl);
    mouse.onmousedown = mouse.onmouseup = mouse.onmousemove = () => client.sendMouseState(mouse.currentState);
    // Keyboard (scoped to the viewer element, which we focus)
    host.tabIndex = 0;
    host.focus();
    const keyboard = new Guacamole.Keyboard(host);
    keyboard.onkeydown = (keysym: number) => {
      client.sendKeyEvent(1, keysym);
    };
    keyboard.onkeyup = (keysym: number) => {
      client.sendKeyEvent(0, keysym);
    };

    // Only track the window when "fit to window" was chosen; for a fixed
    // resolution, leave the desktop at the size the server requested.
    let ro: ResizeObserver | undefined;
    let sizeTimer: ReturnType<typeof setTimeout> | undefined;
    if (dynamicResize) {
      ro = new ResizeObserver(() => sendSize());
      ro.observe(host);
      sizeTimer = setTimeout(sendSize, 500);
    }

    return () => {
      if (sizeTimer) clearTimeout(sizeTimer);
      ro?.disconnect();
      try {
        keyboard.reset();
      } catch {
        /* ignore */
      }
      try {
        client.disconnect();
      } catch {
        /* ignore */
      }
      if (displayEl.parentNode === host) host.removeChild(displayEl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticket.token]);

  return (
    <div className="fixed inset-0 z-50 bg-black flex flex-col">
      <div className="h-12 shrink-0 bg-sidebar border-b border-border flex items-center justify-between px-4">
        <SessionHeaderTitle proto="RDP" icon={<MonitorSmartphone className="h-4 w-4 text-primary shrink-0" />} title={title} />
        <div className="flex items-center gap-3 text-sm">
          <span
            className={`inline-flex items-center gap-1.5 ${
              status === 'connected'
                ? 'text-emerald-400'
                : status === 'connecting'
                  ? 'text-amber-400'
                  : 'text-muted-foreground'
            }`}
          >
            <span
              className={`h-2 w-2 rounded-full ${
                status === 'connected'
                  ? 'bg-emerald-400'
                  : status === 'connecting'
                    ? 'bg-amber-400 animate-pulse'
                    : 'bg-muted-foreground'
              }`}
            />
            {status === 'connected' ? 'Connected' : status === 'connecting' ? 'Connecting…' : 'Disconnected'}
          </span>
          <Button variant="ghost" size="sm" onClick={onClose}>
            <X className="h-4 w-4 mr-1" /> Close
          </Button>
        </div>
      </div>
      {error && (
        <div className="m-3 text-sm rounded-md border border-destructive/40 bg-destructive/10 text-destructive px-3 py-2">
          {error}
        </div>
      )}
      <div ref={hostRef} className="flex-1 relative overflow-auto outline-none grid place-items-center">
        {reconnecting && <ReconnectingOverlay />}
        {status === 'disconnected' && wasConnected && !reconnecting && (
          <SessionLostOverlay onReconnect={onReconnect} onClose={onClose} />
        )}
      </div>
    </div>
  );
}

export function VncViewer({
  session,
  title,
  creds,
  onClose,
  onReconnect,
  reconnect,
  remoteBrowser,
}: {
  session: FabricSessionTicket;
  title: SessionTitleInput;
  /** Optional saved credential to auto-fill (vaulted) instead of prompting. */
  creds?: { username?: string; password?: string };
  onClose: () => void;
  onReconnect?: () => void;
  reconnect?: () => Promise<FabricSessionTicket>;
  /** This viewer is a Remote Browser (ephemeral container), not a VNC target —
   *  tailors the "connection lost" copy (reconnect relaunches a fresh browser). */
  remoteBrowser?: boolean;
}) {
  const screenRef = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<RFB | null>(null);
  // Saved creds are auto-sent once; if they're rejected we fall back to the prompt.
  const triedSavedRef = useRef(false);
  const [ticket, setTicket] = useState(session);
  const [status, setStatus] = useState<'connecting' | 'connected' | 'disconnected'>('connecting');
  const [wasConnected, setWasConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reconnecting = useAutoReconnect(status, wasConnected, reconnect, setTicket);
  // A re-minted VNC ticket carries its own vault creds; prefer those, else the prop.
  const vt = ticket as FabricVncSessionTicket;
  const activeCreds = vt.username || vt.password ? { username: vt.username, password: vt.password } : creds;
  // Which credentials the server asked for (null = no prompt showing). macOS
  // Screen Sharing (Apple RA2) needs username+password; legacy VNC just password.
  const [credTypes, setCredTypes] = useState<string[] | null>(null);
  const [credForm, setCredForm] = useState<{ username: string; password: string; target: string }>({
    username: '',
    password: '',
    target: '',
  });

  // Remote Browser web-credential autofill (manual trigger). The server never sends
  // the credential here — this just arms the in-container helper to fill the login
  // form. Shown only for a Remote Browser session whose route has a `web` credential
  // in `manual` mode. See docs/fabric-remote-browser-credential-injection.md.
  const rbTicket = ticket as FabricRemoteBrowserTicket;
  const canInject = !!remoteBrowser && rbTicket.autofill === 'manual';
  const [injecting, setInjecting] = useState(false);
  const [injected, setInjected] = useState(false);
  useEffect(() => {
    setInjected(false); // a reconnect re-mints the session token → allow injecting again
  }, [ticket.token]);
  const injectCredentials = async () => {
    setInjecting(true);
    try {
      await api.post<FabricInjectResult>(`/api/fabric/remote-browser/${ticket.token}/inject`);
      setInjected(true);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not inject credentials.');
    } finally {
      setInjecting(false);
    }
  };

  useEffect(() => {
    if (!screenRef.current) return;
    setStatus('connecting');
    setError(null);
    triedSavedRef.current = false; // allow auto-sending saved creds on each (re)connect
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}${ticket.wsPath}?token=${encodeURIComponent(ticket.token)}`;
    let rfb: RFB | null = null;
    try {
      rfb = new RFB(screenRef.current, url);
      rfbRef.current = rfb;
      rfb.scaleViewport = true;
      rfb.resizeSession = false;
      // macOS Screen Sharing renders the cursor client-side and sometimes sends an
      // empty shape → invisible pointer. Show a dot so it's always locatable.
      rfb.showDotCursor = true;
      rfb.addEventListener('connect', () => {
        setStatus('connected');
        setWasConnected(true);
        setCredTypes(null);
      });
      rfb.addEventListener('disconnect', (e) => {
        setStatus('disconnected');
        const d = (e as CustomEvent).detail;
        if (d && !d.clean) setError('The screen-sharing connection was closed.');
      });
      rfb.addEventListener('credentialsrequired', (e) => {
        const types: string[] = (e as CustomEvent).detail?.types ?? ['password'];
        // If we have a vaulted credential that satisfies every requested field,
        // auto-send it once (no prompt). Otherwise show the inline overlay — which
        // noVNC re-fires until every requested credential is supplied.
        const canSatisfy =
          !!activeCreds &&
          (!types.includes('username') || !!activeCreds.username) &&
          (!types.includes('password') || !!activeCreds.password);
        if (canSatisfy && !triedSavedRef.current) {
          triedSavedRef.current = true;
          const auto: { username?: string; password?: string; target?: string } = {};
          if (types.includes('username')) auto.username = activeCreds!.username ?? '';
          if (types.includes('password')) auto.password = activeCreds!.password ?? '';
          rfb?.sendCredentials(auto);
          return;
        }
        setError(null);
        setCredForm({ username: '', password: '', target: '' });
        setCredTypes(types);
      });
      rfb.addEventListener('securityfailure', (e) => {
        const d = (e as CustomEvent).detail;
        setError(`Authentication failed${d?.reason ? `: ${d.reason}` : ''}.`);
        setCredTypes(null);
      });
    } catch {
      setError('Failed to start the screen-sharing session.');
    }
    return () => {
      rfbRef.current = null;
      try {
        rfb?.disconnect();
      } catch {
        /* ignore */
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticket.token]);

  function submitCredentials() {
    if (!credTypes) return;
    const creds: { username?: string; password?: string; target?: string } = {};
    if (credTypes.includes('username')) creds.username = credForm.username;
    if (credTypes.includes('password')) creds.password = credForm.password;
    if (credTypes.includes('target')) creds.target = credForm.target;
    setCredTypes(null);
    try {
      rfbRef.current?.sendCredentials(creds);
    } catch {
      setError('Failed to send credentials.');
    }
  }

  // Manual reconnect for the "Connection lost" overlay. Prefer the caller's handler
  // (in-page viewers reopen the connect dialog); otherwise, when we can re-mint —
  // e.g. a Remote Browser opened in its own tab, which relaunches a fresh container —
  // do it here and swap in the new ticket (the effect reconnects on the token change).
  const manualReconnect = onReconnect
    ? onReconnect
    : reconnect
      ? () => {
          setStatus('connecting');
          setError(null);
          void reconnect()
            .then((t) => setTicket(t))
            .catch(() => setStatus('disconnected'));
        }
      : undefined;

  return (
    <div className="fixed inset-0 z-50 bg-black flex flex-col">
      <div className="h-12 shrink-0 bg-sidebar border-b border-border flex items-center justify-between px-4">
        <SessionHeaderTitle proto={remoteBrowser ? 'Web' : 'VNC'} icon={<Monitor className="h-4 w-4 text-primary shrink-0" />} title={title} />
        <div className="flex items-center gap-3 text-sm">
          <span
            className={`inline-flex items-center gap-1.5 ${
              status === 'connected'
                ? 'text-emerald-400'
                : status === 'connecting'
                  ? 'text-amber-400'
                  : 'text-muted-foreground'
            }`}
          >
            <span
              className={`h-2 w-2 rounded-full ${
                status === 'connected'
                  ? 'bg-emerald-400'
                  : status === 'connecting'
                    ? 'bg-amber-400 animate-pulse'
                    : 'bg-muted-foreground'
              }`}
            />
            {status === 'connected' ? 'Connected' : status === 'connecting' ? 'Connecting…' : 'Disconnected'}
          </span>
          {canInject && status === 'connected' && (
            <Button
              variant="ghost"
              size="sm"
              onClick={injectCredentials}
              disabled={injecting || injected}
              title="Fill the login form on this page with the route's saved web credential"
            >
              <KeyRound className="h-4 w-4 mr-1" />
              {injected ? 'Credentials sent' : injecting ? 'Injecting…' : 'Inject login'}
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={onClose}>
            <X className="h-4 w-4 mr-1" /> Close
          </Button>
        </div>
      </div>
      {error && (
        <div className="m-3 text-sm rounded-md border border-destructive/40 bg-destructive/10 text-destructive px-3 py-2">
          {error}
        </div>
      )}
      <div className="flex-1 relative overflow-hidden">
        {/* The RFB canvas mounts here — must fill the pane so noVNC's scaleViewport
            has real dimensions to scale into (an unsized container renders black). */}
        <div ref={screenRef} className="absolute inset-0 overflow-auto grid place-items-center" />
        {reconnecting && <ReconnectingOverlay />}
        {status === 'disconnected' && wasConnected && !credTypes && !reconnecting && (
          <SessionLostOverlay
            onReconnect={manualReconnect}
            onClose={onClose}
            description={
              remoteBrowser
                ? 'The remote browser session ended (the screen stream closed). Reconnect to open a fresh browser on this page.'
                : undefined
            }
          />
        )}
        {credTypes && (
          <div className="absolute inset-0 z-10 grid place-items-center bg-black/70 backdrop-blur-sm">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                submitCredentials();
              }}
              className="w-[22rem] max-w-[90vw] rounded-lg border border-border bg-sidebar p-5 shadow-xl space-y-4"
            >
              <div className="flex items-center gap-2 text-sm">
                <Monitor className="h-4 w-4 text-primary" />
                <span className="font-medium">Authenticate to {typeof title === 'string' ? title : title.name}</span>
              </div>
              {credTypes.includes('username') && (
                <p className="text-xs text-muted-foreground -mt-1">
                  Use the macOS account you log in to that Mac with (it must be allowed in Screen Sharing).
                </p>
              )}
              {credTypes.includes('username') && (
                <div>
                  <Label>Username</Label>
                  <Input
                    autoFocus
                    autoComplete="username"
                    placeholder="e.g. ember"
                    value={credForm.username}
                    onChange={(e) => setCredForm((f) => ({ ...f, username: e.target.value }))}
                  />
                </div>
              )}
              {credTypes.includes('password') && (
                <div>
                  <Label>Password</Label>
                  <Input
                    type="password"
                    autoComplete="current-password"
                    autoFocus={!credTypes.includes('username')}
                    placeholder="••••••••"
                    value={credForm.password}
                    onChange={(e) => setCredForm((f) => ({ ...f, password: e.target.value }))}
                  />
                </div>
              )}
              {credTypes.includes('target') && (
                <div>
                  <Label>Target</Label>
                  <Input
                    placeholder="Target"
                    value={credForm.target}
                    onChange={(e) => setCredForm((f) => ({ ...f, target: e.target.value }))}
                  />
                </div>
              )}
              <div className="flex justify-end gap-2 pt-1">
                <Button type="button" variant="outline" size="sm" onClick={onClose}>
                  Cancel
                </Button>
                <Button type="submit" size="sm">
                  Connect
                </Button>
              </div>
            </form>
          </div>
        )}
      </div>
    </div>
  );
}

// ── VNC connect dialog (vault-credential picker) ─────────────────────────────

/**
 * Start a Web (Remote Browser) session: pick the remote screen size for this
 * session. Preselects the user's last choice (saved as a per-user preference);
 * first time defaults to "Fit to my window".
 */
function RemoteBrowserConnectDialog({
  agent,
  target,
  onClose,
  onConnected,
}: {
  agent: FabricAgentDto;
  target: FabricTargetDto;
  onClose: () => void;
  onConnected: (ticket: FabricRemoteBrowserTicket, win: Window | null, geometry: string) => void;
}) {
  // choice: 'fit' | a preset "WxH" | 'custom'
  const [choice, setChoice] = useState('fit');
  const [customW, setCustomW] = useState('1920');
  const [customH, setCustomH] = useState('1080');
  const [fit, setFit] = useState(fitGeometry);
  const [newTab, setNewTab] = useState(prefNewTab());
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // Keep the "fit" size current if the window is resized while the dialog is open.
  useEffect(() => {
    const onResize = () => setFit(fitGeometry());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Preselect the last choice.
  useEffect(() => {
    api
      .get<{ value: unknown }>(`/api/account/preferences/${WEB_RES_PREF}`)
      .then(({ value }) => {
        if (typeof value !== 'string' || !value) return;
        if (value === 'fit' || WEB_RES_PRESETS.some((p) => p.value === value)) {
          setChoice(value);
          return;
        }
        const g = parseGeometry(value);
        if (g) {
          setChoice('custom');
          setCustomW(String(g.w));
          setCustomH(String(g.h));
        }
      })
      .catch(() => { /* no saved choice — keep "fit" */ });
  }, []);

  const customErr = (() => {
    if (choice !== 'custom') return null;
    const w = Number(customW), h = Number(customH);
    if (!Number.isFinite(w) || !Number.isFinite(h) || !customW || !customH) return 'Enter a width and height.';
    if (w < WEB_RES_MIN.w || h < WEB_RES_MIN.h || w > WEB_RES_MAX.w || h > WEB_RES_MAX.h) {
      return `Must be between ${WEB_RES_MIN.w} × ${WEB_RES_MIN.h} and ${WEB_RES_MAX.w} × ${WEB_RES_MAX.h}.`;
    }
    return null;
  })();

  const geometry =
    choice === 'fit'
      ? fit
      : choice === 'custom'
        ? `${clampEven(Number(customW), WEB_RES_MIN.w, WEB_RES_MAX.w)}x${clampEven(Number(customH), WEB_RES_MIN.h, WEB_RES_MAX.h)}`
        : choice;

  const submit = async () => {
    if (customErr) return;
    setErr(null);
    // Remember the choice for next time ("fit" stays "fit", so it re-measures the window).
    const remember = choice === 'fit' ? 'fit' : geometry;
    api.put(`/api/account/preferences/${WEB_RES_PREF}`, { value: remember }).catch(() => {});
    const win = newTab ? window.open('about:blank', '_blank') : null;
    setBusy(true);
    try {
      const resp = await api.post<FabricRemoteBrowserTicket | FabricApprovalPending>(
        `/api/fabric/agents/${agent.id}/targets/${target.id}/remote-browser-session`,
        { geometry },
      );
      const ticket = await awaitSession(resp, () => setWaiting(true));
      onConnected(ticket, win, geometry);
    } catch (e) {
      win?.close();
      setErr(e instanceof ApiError ? e.message : 'Failed to start Remote Browser.');
      setBusy(false);
      setWaiting(false);
    }
  };

  const [fw, fh] = fit.split('x');
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Open ${target.label?.trim() || 'Web session'}`}
      description={`Web · ${target.webUrl || ''} via ${agent.name}`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button onClick={submit} disabled={busy || !!customErr}>
            {busy ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Globe className="h-4 w-4 mr-1" />}
            {busy && !waiting ? 'Starting browser…' : 'Connect'}
          </Button>
        </>
      }
    >
      {waiting && <WaitingApproval />}
      {err && (
        <div className="mb-4 text-sm rounded-md border border-destructive/40 bg-destructive/10 text-destructive px-3 py-2">{err}</div>
      )}
      <div className="space-y-4">
        <div>
          <Label htmlFor="web-res">Screen size</Label>
          <select id="web-res" className={selectCls} value={choice} onChange={(e) => setChoice(e.target.value)} disabled={busy}>
            <option value="fit">Fit to my window ({fw} × {fh})</option>
            {WEB_RES_PRESETS.map((p) => (
              <option key={p.value} value={p.value}>{p.label}</option>
            ))}
            <option value="custom">Custom…</option>
          </select>
          <p className="mt-1 text-xs text-muted-foreground">
            The size of the remote browser's screen for this session. Bigger shows more of the page; if it
            doesn't match your window the picture is scaled to fit. Your choice is remembered for next time.
          </p>
        </div>

        {choice === 'custom' && (
          <div>
            <div className="flex items-end gap-2">
              <div className="flex-1">
                <Label htmlFor="web-res-w">Width</Label>
                <Input id="web-res-w" inputMode="numeric" value={customW} onChange={(e) => setCustomW(e.target.value.replace(/\D/g, ''))} disabled={busy} />
              </div>
              <span className="pb-2 text-muted-foreground">×</span>
              <div className="flex-1">
                <Label htmlFor="web-res-h">Height</Label>
                <Input id="web-res-h" inputMode="numeric" value={customH} onChange={(e) => setCustomH(e.target.value.replace(/\D/g, ''))} disabled={busy} />
              </div>
            </div>
            {customErr && <p className="mt-1 text-xs text-destructive">{customErr}</p>}
          </div>
        )}

        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={newTab} onChange={(e) => setNewTab(e.target.checked)} disabled={busy} />
          Open in a new browser tab
        </label>
      </div>
    </Dialog>
  );
}

function VncConnectDialog({
  agent,
  target,
  canManage,
  onClose,
  onConnected,
  onChanged,
}: {
  agent: FabricAgentDto;
  target: FabricTargetDto;
  canManage: boolean;
  onClose: () => void;
  onConnected: (ticket: FabricVncSessionTicket, win: Window | null) => void;
  onChanged: () => void;
}) {
  const ownKey = `fabric/${agent.id}/${target.id}`;
  const [savedExists, setSavedExists] = useState(target.hasCredential);
  const [credOptions, setCredOptions] = useState<{ key: string; label: string }[]>([]);
  const [credSource, setCredSource] = useState(target.hasCredential ? ownKey : 'manual');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [save, setSave] = useState(false);
  const [saveAs, setSaveAs] = useState('');
  const [saveScope, setSaveScope] = useState<SaveScope>('machine');
  const [newTab, setNewTab] = useState(prefNewTab());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const isManual = credSource === 'manual';

  useEffect(() => {
    api
      .get<{ key: string; label: string }[]>('/api/fabric/credentials?kind=vnc')
      .then((list) => setCredOptions(list.filter((c) => c.key !== ownKey)))
      .catch(() => setCredOptions([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submit = async () => {
    setErr(null);
    let body: FabricVncConnectInput;
    if (credSource === ownKey) body = { useSaved: true };
    else if (!isManual) body = { secretRef: credSource };
    else {
      const saving = save && canManage && !!password;
      body = {
        username: username.trim() || undefined,
        password: password || undefined,
        save: saving,
        saveAs: saveScope === 'reusable' ? saveAs.trim() || undefined : undefined,
      };
    }
    const win = newTab ? window.open('about:blank', '_blank') : null;
    setBusy(true);
    try {
      const resp = await api.post<FabricVncSessionTicket | FabricApprovalPending>(
        `/api/fabric/agents/${agent.id}/targets/${target.id}/vnc-session`,
        body,
      );
      const ticket = await awaitSession(resp, () => setWaiting(true));
      if (isManual && save && canManage && password) onChanged();
      onConnected(ticket, win);
    } catch (e) {
      win?.close();
      setErr(e instanceof ApiError ? e.message : 'Failed to open VNC session.');
      setBusy(false);
      setWaiting(false);
    }
  };

  const forget = async () => {
    if (!confirm('Forget the saved credential for this target?')) return;
    try {
      await api.delete(`/api/fabric/agents/${agent.id}/targets/${target.id}/credential`);
      setSavedExists(false);
      if (credSource === ownKey) setCredSource('manual');
      onChanged();
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Failed to remove credential.');
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Connect to ${agent.name}`}
      description={`VNC · ${target.host}:${target.port}`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button onClick={submit} disabled={busy}>
            {busy ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Monitor className="h-4 w-4 mr-1" />}
            Connect
          </Button>
        </>
      }
    >
      {waiting && <WaitingApproval />}
      {err && (
        <div className="mb-4 text-sm rounded-md border border-destructive/40 bg-destructive/10 text-destructive px-3 py-2">{err}</div>
      )}
      <div className="space-y-4">
        <div>
          <Label>Credential</Label>
          <select className={selectCls} value={credSource} onChange={(e) => setCredSource(e.target.value)}>
            {savedExists && <option value={ownKey}>Saved for this machine</option>}
            {credOptions.map((c) => (
              <option key={c.key} value={c.key}>{c.label}</option>
            ))}
            <option value="manual">Enter manually…</option>
          </select>
          {savedExists && credSource === ownKey && canManage && (
            <button type="button" className="mt-1 text-xs text-muted-foreground hover:text-destructive" onClick={forget}>
              Forget saved credential
            </button>
          )}
        </div>

        {isManual && (
          <>
            <p className="text-xs text-muted-foreground -mb-1">
              macOS Screen Sharing needs the Mac account username + password. Leave blank for a legacy
              password-only VNC server (you'll be prompted in the viewer).
            </p>
            <div>
              <Label>Username (macOS account)</Label>
              <Input value={username} placeholder="e.g. ember" onChange={(e) => setUsername(e.target.value)} />
            </div>
            <div>
              <Label>Password</Label>
              <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </div>
            {canManage && password && (
              <SaveCredentialFields
                save={save} setSave={setSave}
                scope={saveScope} setScope={setSaveScope}
                saveAs={saveAs} setSaveAs={setSaveAs}
                idPrefix="vnc"
              />
            )}
          </>
        )}

        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={newTab} onChange={(e) => setNewTab(e.target.checked)} />
          Open in a new browser tab
        </label>
      </div>
    </Dialog>
  );
}

// ── SFTP file browser ────────────────────────────────────────────────────────

function joinPath(dir: string, name: string): string {
  if (dir === '/') return `/${name}`;
  return `${dir.replace(/\/+$/, '')}/${name}`;
}

function parentPath(p: string): string {
  const s = p.replace(/\/+$/, '');
  const i = s.lastIndexOf('/');
  return i <= 0 ? '/' : s.slice(0, i);
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

/**
 * A file browser + transfer panel for a host, over SFTP (the same SSH connection
 * the terminal uses, tunnelled through the agent). Step 1 authenticates (reusing
 * the credential picker); step 2 browses/uploads/downloads.
 */
function FilesBrowser({
  agent,
  target,
  onClose,
}: {
  agent: FabricAgentDto;
  target: FabricTargetDto;
  onClose: () => void;
}) {
  const ownKey = `fabric/${agent.id}/${target.id}`;
  const [phase, setPhase] = useState<'connect' | 'browsing'>('connect');
  // connect state (mirrors SshConnectDialog)
  const [credOptions, setCredOptions] = useState<{ key: string; label: string }[]>([]);
  const [credSource, setCredSource] = useState(target.hasCredential ? ownKey : 'manual');
  const [username, setUsername] = useState('root');
  const [method, setMethod] = useState<'password' | 'key'>('password');
  const [password, setPassword] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const isManual = credSource === 'manual';
  // browse state
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [listing, setListing] = useState<FabricSftpListing | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [uploading, setUploading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api
      .get<{ key: string; label: string }[]>('/api/fabric/credentials?kind=ssh')
      .then((list) => setCredOptions(list.filter((c) => c.key !== ownKey)))
      .catch(() => setCredOptions([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Best-effort close the SFTP session when the panel unmounts.
  const sessionRef = useRef<string | null>(null);
  useEffect(() => { sessionRef.current = sessionId; }, [sessionId]);
  useEffect(
    () => () => {
      const id = sessionRef.current;
      if (id) api.post(`/api/fabric/sftp/${id}/close`).catch(() => {});
    },
    [],
  );

  const connect = async () => {
    setErr(null);
    let body: FabricSshConnectInput;
    if (!isManual) {
      body = credSource === ownKey ? { useSaved: true } : { secretRef: credSource };
    } else {
      if (!username.trim()) return setErr('A username is required.');
      if (method === 'password' ? !password : !privateKey.trim()) {
        return setErr(method === 'password' ? 'Enter a password.' : 'Paste a private key.');
      }
      body =
        method === 'password'
          ? { username: username.trim(), password }
          : { username: username.trim(), privateKey, passphrase: passphrase || undefined };
    }
    setBusy(true);
    try {
      const res = await api.post<FabricSftpOpenResult>(
        `/api/fabric/agents/${agent.id}/targets/${target.id}/sftp/open`,
        body,
      );
      setSessionId(res.sessionId);
      setListing(res.listing);
      setPhase('browsing');
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Failed to open the file session.');
    } finally {
      setBusy(false);
    }
  };

  const navigate = async (path: string) => {
    if (!sessionId) return;
    setLoadingList(true);
    setErr(null);
    try {
      setListing(await api.post<FabricSftpListing>(`/api/fabric/sftp/${sessionId}/ls`, { path }));
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Failed to list directory.');
    } finally {
      setLoadingList(false);
    }
  };

  const openEntry = (e: FabricSftpEntry) => {
    if (!listing) return;
    if (e.type === 'dir' || e.type === 'link') navigate(joinPath(listing.path, e.name));
  };

  const download = (e: FabricSftpEntry) => {
    if (!listing || !sessionId) return;
    const url = `/api/fabric/sftp/${sessionId}/download?path=${encodeURIComponent(joinPath(listing.path, e.name))}`;
    const a = document.createElement('a');
    a.href = url;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const doUpload = async (files: FileList | null) => {
    if (!files || !files.length || !listing || !sessionId) return;
    setUploading(true);
    setErr(null);
    try {
      for (const f of Array.from(files)) {
        const res = await fetch(
          `/api/fabric/sftp/${sessionId}/upload?dir=${encodeURIComponent(listing.path)}&name=${encodeURIComponent(f.name)}`,
          { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/octet-stream' }, body: f },
        );
        if (!res.ok) {
          const t = await res.text().catch(() => '');
          throw new Error(t ? (JSON.parse(t).message ?? res.statusText) : res.statusText);
        }
      }
      await navigate(listing.path);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Upload failed.');
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  const mkdir = async () => {
    if (!listing || !sessionId) return;
    const name = window.prompt('New folder name:');
    if (!name?.trim()) return;
    try {
      await api.post(`/api/fabric/sftp/${sessionId}/mkdir`, { path: joinPath(listing.path, name.trim()) });
      await navigate(listing.path);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : 'Failed to create folder.');
    }
  };

  const rename = async (e: FabricSftpEntry) => {
    if (!listing || !sessionId) return;
    const next = window.prompt(`Rename "${e.name}" to:`, e.name);
    if (!next?.trim() || next === e.name) return;
    try {
      await api.post(`/api/fabric/sftp/${sessionId}/rename`, {
        from: joinPath(listing.path, e.name),
        to: joinPath(listing.path, next.trim()),
      });
      await navigate(listing.path);
    } catch (err2) {
      setErr(err2 instanceof ApiError ? err2.message : 'Rename failed.');
    }
  };

  const remove = async (e: FabricSftpEntry) => {
    if (!listing || !sessionId) return;
    if (!confirm(`Delete "${e.name}"? This cannot be undone.`)) return;
    try {
      await api.post(`/api/fabric/sftp/${sessionId}/rm`, {
        path: joinPath(listing.path, e.name),
        dir: e.type === 'dir',
      });
      await navigate(listing.path);
    } catch (err2) {
      setErr(err2 instanceof ApiError ? err2.message : 'Delete failed.');
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/80 flex flex-col">
      <div className="h-12 shrink-0 bg-sidebar border-b border-border flex items-center justify-between px-4">
        <span className="text-sm inline-flex items-center gap-2 min-w-0">
          <FolderOpen className="h-4 w-4 text-primary shrink-0" />
          <span className="text-muted-foreground">Files ·</span>
          <span className="truncate">{agent.name}</span>
        </span>
        <Button variant="ghost" size="sm" onClick={onClose}>
          <X className="h-4 w-4 mr-1" /> Close
        </Button>
      </div>

      <div className="flex-1 overflow-auto p-4">
        <div className="mx-auto max-w-3xl">
          {err && (
            <div className="mb-3 text-sm rounded-md border border-destructive/40 bg-destructive/10 text-destructive px-3 py-2">
              {err}
            </div>
          )}

          {phase === 'connect' ? (
            <Card>
              <CardContent className="p-5 space-y-4">
                <p className="text-sm text-muted-foreground">
                  Connect over SFTP to <code className="text-foreground/80">{target.host}:{target.port}</code> to browse and transfer files.
                </p>
                <div>
                  <Label>Credential</Label>
                  <select className={selectCls} value={credSource} onChange={(e) => setCredSource(e.target.value)}>
                    {target.hasCredential && <option value={ownKey}>Saved for this machine</option>}
                    {credOptions.map((c) => (
                      <option key={c.key} value={c.key}>{c.label}</option>
                    ))}
                    <option value="manual">Enter manually…</option>
                  </select>
                </div>
                {isManual && (
                  <>
                    <div>
                      <Label>Username</Label>
                      <Input value={username} onChange={(e) => setUsername(e.target.value)} />
                    </div>
                    <div>
                      <Label>Authentication</Label>
                      <select className={selectCls} value={method} onChange={(e) => setMethod(e.target.value as 'password' | 'key')}>
                        <option value="password">Password</option>
                        <option value="key">Private key</option>
                      </select>
                    </div>
                    {method === 'password' ? (
                      <div>
                        <Label>Password</Label>
                        <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
                      </div>
                    ) : (
                      <>
                        <div>
                          <Label>Private key</Label>
                          <textarea
                            className="mt-1 w-full h-28 rounded-md border border-input bg-background/60 px-2 py-1.5 text-xs font-mono"
                            value={privateKey}
                            onChange={(e) => setPrivateKey(e.target.value)}
                            placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                          />
                        </div>
                        <div>
                          <Label>Passphrase (optional)</Label>
                          <Input type="password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />
                        </div>
                      </>
                    )}
                  </>
                )}
                <div className="flex justify-end gap-2">
                  <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
                  <Button onClick={connect} disabled={busy}>
                    {busy ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <FolderOpen className="h-4 w-4 mr-1" />}
                    Open files
                  </Button>
                </div>
              </CardContent>
            </Card>
          ) : (
            <div>
              {/* Toolbar */}
              <div className="flex items-center gap-2 mb-3">
                <Button variant="outline" size="icon" className="h-8 w-8" title="Up a level"
                  onClick={() => listing && navigate(parentPath(listing.path))}
                  disabled={loadingList || listing?.path === '/'}>
                  <ArrowUp className="h-4 w-4" />
                </Button>
                <Button variant="outline" size="icon" className="h-8 w-8" title="Refresh"
                  onClick={() => listing && navigate(listing.path)} disabled={loadingList}>
                  {loadingList ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                </Button>
                <code className="flex-1 min-w-0 truncate text-xs bg-muted/40 rounded px-2 py-1.5 border border-border/60">
                  {listing?.path}
                </code>
                <Button variant="outline" size="sm" onClick={mkdir} disabled={loadingList}>
                  <FolderPlus className="h-4 w-4 mr-1" /> New folder
                </Button>
                <Button size="sm" onClick={() => fileInput.current?.click()} disabled={uploading || loadingList}>
                  {uploading ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Upload className="h-4 w-4 mr-1" />}
                  Upload
                </Button>
                <input ref={fileInput} type="file" multiple className="hidden" onChange={(e) => doUpload(e.target.files)} />
              </div>

              <div className="rounded-md border border-border/60 divide-y divide-border/60 bg-card/40">
                {listing && listing.entries.length === 0 && (
                  <div className="px-3 py-6 text-center text-sm text-muted-foreground">Empty directory</div>
                )}
                {listing?.entries.map((e) => {
                  const navigable = e.type === 'dir' || e.type === 'link';
                  return (
                    <div key={e.name} className="flex items-center gap-3 px-3 py-1.5 text-sm group">
                      <button
                        type="button"
                        className={`flex items-center gap-2 min-w-0 flex-1 text-left ${navigable ? 'cursor-pointer hover:text-primary' : 'cursor-default'}`}
                        onClick={() => navigable && openEntry(e)}
                        disabled={!navigable}
                      >
                        {e.type === 'dir' ? (
                          <Folder className="h-4 w-4 shrink-0 text-primary" />
                        ) : e.type === 'link' ? (
                          <FileSymlink className="h-4 w-4 shrink-0 text-accent" />
                        ) : (
                          <FileIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
                        )}
                        <span className="truncate">{e.name}</span>
                      </button>
                      <span className="text-xs text-muted-foreground shrink-0 w-20 text-right hidden sm:block">
                        {e.type === 'file' ? fmtSize(e.size) : ''}
                      </span>
                      <span className="text-xs text-muted-foreground shrink-0 w-36 text-right hidden md:block">
                        {e.mtime ? new Date(e.mtime).toLocaleString() : ''}
                      </span>
                      <span className="flex items-center gap-1 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity">
                        {e.type === 'file' && (
                          <button type="button" title="Download" className="p-1 hover:text-primary" onClick={() => download(e)}>
                            <Download className="h-3.5 w-3.5" />
                          </button>
                        )}
                        <button type="button" title="Rename" className="p-1 hover:text-primary" onClick={() => rename(e)}>
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                        <button type="button" title="Delete" className="p-1 hover:text-destructive" onClick={() => remove(e)}>
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
