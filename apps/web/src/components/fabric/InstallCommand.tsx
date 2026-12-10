import { useState } from 'react';
import { Check, Copy, Loader2, RotateCcw, Wrench } from 'lucide-react';
import type { FabricEnrollmentDto } from '@cerebro/shared';
import { api, ApiError } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Dialog } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { getAppTimeZone } from '@/lib/timezone';

/** "3:42 PM" in the app's time zone (America/Chicago by default). */
function fmtClock(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { timeZone: getAppTimeZone(), hour: 'numeric', minute: '2-digit' });
}

function CopyBtn({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0" title="Copy"
      onClick={async () => { try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500); } catch { /* clipboard blocked */ } }}>
      {done ? <Check className="h-4 w-4 text-emerald-400" /> : <Copy className="h-4 w-4" />}
    </Button>
  );
}

/** The copy-paste install one-liner (primary OS first, the other behind a toggle). */
export function InstallCommandBlock({ enrollment, hint }: { enrollment: FabricEnrollmentDto; hint?: React.ReactNode }) {
  const win = enrollment.agent.os === 'windows';
  const cmd = win ? enrollment.installWindows : enrollment.installLinux;
  const other = win ? enrollment.installLinux : enrollment.installWindows;
  return (
    <div className="space-y-3">
      <div>
        <Label>Install command ({win ? 'Windows PowerShell (admin)' : 'Linux / macOS (sudo)'})</Label>
        <div className="mt-1 flex items-start gap-2 rounded-md border border-input bg-background/60 p-2">
          <code className="flex-1 text-xs break-all font-mono">{cmd}</code>
          <CopyBtn text={cmd} />
        </div>
        {hint}
      </div>
      <details className="text-sm">
        <summary className="cursor-pointer text-muted-foreground">Show {win ? 'Linux / macOS' : 'Windows'} command</summary>
        <div className="mt-1 flex items-start gap-2 rounded-md border border-input bg-background/60 p-2">
          <code className="flex-1 text-xs break-all font-mono">{other}</code>
          <CopyBtn text={other} />
        </div>
      </details>
      <p className="text-xs text-muted-foreground">
        Works until {fmtClock(enrollment.enrollExpiresAt)}. Lost it or it expired? Make a new one the same way any time — this one then stops working.
      </p>
    </div>
  );
}

/** Mint a new install command for an existing agent (see FabricService.reissueEnrollment). */
export function reissueEnrollment(agentId: string, fresh = false): Promise<FabricEnrollmentDto> {
  return api.post<FabricEnrollmentDto>(`/api/fabric/agents/${encodeURIComponent(agentId)}/enrollment`, { fresh });
}

/** "Show install command again" for an agent that hasn't checked in yet. */
export function ReissueDialog({ agentId, name, onClose }: { agentId: string; name: string; onClose: () => void }) {
  const [res, setRes] = useState<FabricEnrollmentDto | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function go() {
    setBusy(true); setErr(null);
    try { setRes(await reissueEnrollment(agentId)); } catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not make a new install command.'); } finally { setBusy(false); }
  }
  return (
    <Dialog open onClose={onClose} size="lg" title={`Install command for ${name}`}
      description={res ? 'Run this on the machine. It replaces any earlier command for this agent.' : 'The first command can’t be shown again (Cerebro only keeps a fingerprint of it). Make a new one — the old one stops working.'}
      footer={res ? <Button onClick={onClose}>Done</Button> : <><Button variant="ghost" onClick={onClose}>Cancel</Button><Button onClick={go} disabled={busy}>{busy && <Loader2 className="h-4 w-4 animate-spin" />} Make a new command</Button></>}>
      {err && <div className="text-sm rounded-md px-3 py-2 border border-destructive/40 bg-destructive/10 text-destructive mb-3">{err}</div>}
      {res && <InstallCommandBlock enrollment={res} />}
    </Dialog>
  );
}

/**
 * "Reinstall agent" for an already-enrolled agent. Both choices keep the same
 * agent record (history, routes, settings). Repair re-runs the installer with
 * the box's saved sign-in; Fresh makes the box enroll again and replaces it.
 */
export function ReinstallDialog({ agentId, name, onClose }: { agentId: string; name: string; onClose: () => void }) {
  const [fresh, setFresh] = useState(false);
  const [res, setRes] = useState<FabricEnrollmentDto | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function go() {
    setBusy(true); setErr(null);
    try { setRes(await reissueEnrollment(agentId, fresh)); } catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not make an install command.'); } finally { setBusy(false); }
  }
  const choice = (on: boolean, icon: React.ReactNode, title: string, body: string, pick: () => void) => (
    <button type="button" onClick={pick}
      className={cn('w-full text-left rounded-lg border p-3 transition-colors', on ? 'border-primary bg-primary/10' : 'border-border bg-background/40 hover:bg-background/70')}>
      <div className="flex items-center gap-2 font-medium text-sm">{icon}{title}</div>
      <p className="text-xs text-muted-foreground mt-1">{body}</p>
    </button>
  );
  return (
    <Dialog open onClose={onClose} size="lg" title={`Reinstall ${name}`}
      description={res ? 'Run this on the machine.' : 'Get an install command for this same agent. Nothing changes until you run it.'}
      footer={res ? <Button onClick={onClose}>Done</Button> : <><Button variant="ghost" onClick={onClose}>Cancel</Button><Button onClick={go} disabled={busy}>{busy && <Loader2 className="h-4 w-4 animate-spin" />} Get install command</Button></>}>
      <div className="space-y-3">
        {err && <div className="text-sm rounded-md px-3 py-2 border border-destructive/40 bg-destructive/10 text-destructive">{err}</div>}
        {!res ? (
          <>
            {choice(!fresh, <Wrench className="h-4 w-4 text-primary" />, 'Repair or update in place',
              'The agent is still on this machine (broken service, old version, changed address). Re-installs it and keeps its existing sign-in. Safe on a working agent.',
              () => setFresh(false))}
            {choice(fresh, <RotateCcw className="h-4 w-4 text-amber-300" />, 'Fresh install (machine rebuilt or agent wiped)',
              'The machine enrolls again as this same agent, so its history, routes and settings stay. Once it connects, its new sign-in replaces the old one, and any other copy still using the old sign-in is cut off.',
              () => setFresh(true))}
          </>
        ) : (
          <>
            {res.fresh && (
              <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-300/90">
                Fresh install: this command removes the machine&rsquo;s saved agent sign-in before installing. Run it only on {name}.
              </div>
            )}
            <InstallCommandBlock enrollment={res} />
          </>
        )}
      </div>
    </Dialog>
  );
}
