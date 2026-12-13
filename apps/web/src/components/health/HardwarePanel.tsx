import { useState } from 'react';
import { CheckCheck, Cpu, Fan, HardDrive, Loader2, Plug, RefreshCw, Thermometer, Zap } from 'lucide-react';
import type { HealthDriveView, HealthHwFast, HealthMachine, HealthPool, HealthThresholds } from '@cerebro/shared';
import { api, ApiError } from '@/lib/api';
import { getAppTimeZone } from '@/lib/timezone';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { PctBar, fmtAgo, fmtBytes } from './health-ui';

/**
 * Hardware health (agent 0.15+, docs/health-monitoring.md#hardware): temperatures,
 * fans, power and power supplies from the latest sample; drives (SMART), ZFS pools
 * and ECC memory errors from the 30-minute hardware report.
 */
export function HardwarePanel({ m, t, canManage, onChanged }: {
  m: HealthMachine;
  t?: HealthThresholds;
  canManage: boolean;
  onChanged: (m: HealthMachine) => void;
}) {
  const hw = m.hardware ?? null;
  const fast = m.status !== 'offline' ? m.latest?.hw : undefined;
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const virtualBox = hw?.tools?.virtual || m.inventory?.virtRole === 'guest';
  // A VM with nothing to show: one quiet line instead of an empty panel.
  if (virtualBox && !fast && !hw?.drives?.length && !hw?.pools?.length) {
    return (
      <div className="rounded-lg border border-border bg-card mb-3 px-4 py-3 text-sm text-muted-foreground">
        <span className="font-medium text-foreground">Hardware</span> · This is a virtual machine. Temperatures, fans and drive health are read on the host it runs on.
      </div>
    );
  }
  const old = !hw && !fast && m.agentVersion && versionLess(m.agentVersion, '0.15.0');
  if (!hw && !fast && !old && (m.inventory?.os ?? m.os) !== 'linux') return null;

  async function checkDrives() {
    setBusy('check'); setErr(null); setNote(null);
    try {
      const r = await api.post<{ requested: boolean }>(`/api/machine-health/${m.agentId}/hardware/check`, {});
      setNote(r.requested ? 'Checking drives. Results show here within a minute.' : 'The machine is offline. It checks again when it reconnects.');
    } catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not ask the agent.'); }
    finally { setBusy(null); }
  }
  async function ack(body: { drive?: string; ecc?: boolean }, id: string) {
    setBusy(id); setErr(null);
    try { onChanged(await api.post<HealthMachine>(`/api/machine-health/${m.agentId}/hardware/ack`, body)); }
    catch (e) { setErr(e instanceof ApiError ? e.message : 'Could not save.'); }
    finally { setBusy(null); }
  }

  const tz = getAppTimeZone();
  return (
    <div className="rounded-lg border border-border bg-card mb-3 overflow-hidden">
      <div className="px-4 py-3 flex items-center justify-between gap-3">
        <p className="text-sm font-medium">Hardware</p>
        <div className="flex items-center gap-2">
          {hw?.at && (
            <span className="text-xs text-muted-foreground" title={new Date(hw.at).toLocaleString(undefined, { timeZone: tz })}>
              Drives checked {fmtAgo(hw.at)}
            </span>
          )}
          {m.online && !old && (
            <Button variant="ghost" size="sm" onClick={checkDrives} disabled={busy === 'check'} title="Re-read SMART, ZFS and ECC now (it also runs every 30 minutes)">
              {busy === 'check' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />} Check drives
            </Button>
          )}
        </div>
      </div>
      {err && <div className="mx-4 mb-2 text-sm rounded-md px-3 py-2 border border-destructive/40 bg-destructive/10 text-destructive">{err}</div>}
      {note && <div className="mx-4 mb-2 text-xs text-muted-foreground">{note}</div>}
      {old && (
        <p className="px-4 pb-4 text-sm text-muted-foreground">
          Hardware readings need agent 0.15 or newer. This one ({m.agentVersion}) updates itself on its next connect.
        </p>
      )}

      {fast && <Sensors f={fast} t={t} />}

      {hw && (
        <>
          <Section title={`Drives (${hw.drives.length})`} icon={HardDrive}>
            {hw.drives.length ? (
              <div className="divide-y divide-border">
                {hw.drives.map((d) => (
                  <DriveRow key={d.key} d={d} t={t} canAck={canManage} busy={busy === d.key} onAck={() => ack({ drive: d.key }, d.key)} />
                ))}
              </div>
            ) : (
              <p className="px-4 py-3 text-sm text-muted-foreground">
                {hw.tools?.smartctl ? 'smartctl found no drives it can read.' : <>smartctl isn't installed, so drive health can't be read. Run <code className="text-xs">apt install smartmontools</code> on this machine.</>}
              </p>
            )}
          </Section>
          {!!hw.pools.length && (
            <Section title={`ZFS pools (${hw.pools.length})`} icon={HardDrive}>
              <div className="divide-y divide-border">{hw.pools.map((p) => <PoolRow key={p.name} p={p} />)}</div>
            </Section>
          )}
          {hw.ecc && (
            <div className="border-t border-border px-4 py-2.5 text-sm flex items-center justify-between gap-3">
              <span>
                Memory (ECC) errors since boot:{' '}
                <span className={cn('tabular-nums', hw.ecc.uncorrected ? 'text-red-400' : hw.ecc.corrected ? 'text-amber-400' : 'text-emerald-400')}>
                  {hw.ecc.corrected} corrected, {hw.ecc.uncorrected} uncorrected
                </span>
              </span>
              {canManage && (hw.ecc.corrected > 0 || hw.ecc.uncorrected > 0) && m.issues.some((i) => i.key === 'ecc') && (
                <Button variant="ghost" size="sm" disabled={busy === 'ecc'} onClick={() => ack({ ecc: true }, 'ecc')} title="Count only errors from now on">
                  {busy === 'ecc' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCheck className="h-3.5 w-3.5" />} Mark as seen
                </Button>
              )}
            </div>
          )}
          <ToolHints m={m} />
        </>
      )}
      {!hw && !old && !fast && (
        <p className="px-4 pb-4 text-sm text-muted-foreground">Waiting for the first hardware report (about a minute after the agent starts).</p>
      )}
    </div>
  );
}

function Section({ title, icon: Icon, children }: { title: string; icon: typeof HardDrive; children: React.ReactNode }) {
  return (
    <div className="border-t border-border">
      <div className="flex items-center gap-2 px-4 py-2 bg-muted/40">
        <Icon className="h-3.5 w-3.5 text-muted-foreground" />
        <span className="text-xs uppercase tracking-wider font-medium">{title}</span>
      </div>
      {children}
    </div>
  );
}

function tempTone(c: number | undefined, high?: number, crit?: number): string {
  if (c == null) return '';
  if (crit != null && c >= crit) return 'text-red-400';
  if (high != null && c >= high) return 'text-amber-400';
  return '';
}

function statusTone(s?: string): string {
  return s === 'critical' ? 'text-red-400' : s === 'warning' ? 'text-amber-400' : '';
}

function Sensors({ f, t }: { f: HealthHwFast; t?: HealthThresholds }) {
  const high = f.cpuTempHigh ?? t?.cpuTempWarnC;
  const crit = f.cpuTempCrit ?? (high != null ? high + 10 : undefined);
  const others = (f.temps ?? []).filter((x) => x.kind !== 'cpu' || x.source === 'ipmi');
  const cpus = (f.temps ?? []).filter((x) => x.kind === 'cpu' && x.source !== 'ipmi');
  return (
    <div className="border-t border-border px-4 py-3 space-y-3">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
        <Tile icon={Cpu} label="CPU temperature" value={f.cpuTempC != null ? `${Math.round(f.cpuTempC)} °C` : '—'}
          sub={cpus.length > 1 ? cpus.map((c) => `${c.label} ${Math.round(c.c)}°`).join(' · ') : high != null ? `limit ${Math.round(high)} °C` : undefined}
          tone={tempTone(f.cpuTempC, high, crit)} />
        <Tile icon={Thermometer} label="Inlet (room)" value={f.inletC != null ? `${Math.round(f.inletC)} °C` : '—'} />
        <Tile icon={Plug} label="Power at the wall" value={f.powerWatts != null ? `${Math.round(f.powerWatts)} W` : '—'}
          sub={f.powerWatts == null ? 'needs ipmitool' : undefined} />
        <Tile icon={Zap} label="CPU power" value={f.cpuWatts != null ? `${f.cpuWatts.toFixed(0)} W` : '—'} />
      </div>
      {(!!f.fans?.length || !!others.length || !!f.psus?.length) && (
        <div className="grid gap-3 md:grid-cols-3 text-sm">
          {!!f.fans?.length && (
            <div>
              <p className="text-[11px] uppercase tracking-wider text-muted-foreground mb-1 flex items-center gap-1"><Fan className="h-3 w-3" /> Fans</p>
              <ul className="space-y-0.5">
                {f.fans.map((x) => (
                  <li key={`${x.source}:${x.label}`} className="flex justify-between gap-2">
                    <span className="truncate">{x.label}</span>
                    <span className={cn('tabular-nums', statusTone(x.status))}>{Math.round(x.rpm).toLocaleString()} RPM</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {!!others.length && (
            <div>
              <p className="text-[11px] uppercase tracking-wider text-muted-foreground mb-1 flex items-center gap-1"><Thermometer className="h-3 w-3" /> Temperatures</p>
              <ul className="space-y-0.5">
                {others.map((x) => (
                  <li key={`${x.source}:${x.label}`} className="flex justify-between gap-2">
                    <span className="truncate">{x.label}</span>
                    <span className={cn('tabular-nums', statusTone(x.status) || tempTone(x.c, x.high, x.crit))}>{Math.round(x.c)} °C</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {!!f.psus?.length && (
            <div>
              <p className="text-[11px] uppercase tracking-wider text-muted-foreground mb-1 flex items-center gap-1"><Plug className="h-3 w-3" /> Power supplies</p>
              <ul className="space-y-0.5">
                {f.psus.map((p) => (
                  <li key={p.label} className="flex justify-between gap-2">
                    <span className="truncate">{p.label}</span>
                    <span className={cn('text-right', p.ok ? 'text-emerald-400' : 'text-red-400')} title={p.status}>{p.ok ? 'OK' : p.status ?? 'Fault'}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Tile({ icon: Icon, label, value, sub, tone }: { icon: typeof Cpu; label: string; value: string; sub?: string; tone?: string }) {
  return (
    <div className="rounded-lg border border-border bg-background/40 px-3 py-2">
      <p className="text-[11px] uppercase tracking-wider text-muted-foreground flex items-center gap-1"><Icon className="h-3 w-3" /> {label}</p>
      <p className={cn('text-lg font-semibold tabular-nums', tone)}>{value}</p>
      {sub && <p className="text-xs text-muted-foreground truncate" title={sub}>{sub}</p>}
    </div>
  );
}

const TYPE_LABEL: Record<string, string> = { hdd: 'HDD', ssd: 'SSD', nvme: 'NVMe', unknown: 'Drive' };

function DriveRow({ d, t, canAck, busy, onAck }: { d: HealthDriveView; t?: HealthThresholds; canAck: boolean; busy: boolean; onAck: () => void }) {
  const tone = d.status === 'critical' ? 'text-red-400' : d.status === 'warning' ? 'text-amber-400' : 'text-emerald-400';
  const counters: [string, number | undefined][] = [
    ['reallocated', d.reallocated], ['pending', d.pending], ['uncorrectable', d.uncorrectable], ['media errors', d.mediaErrors], ['CRC', d.crcErrors],
  ];
  const nonzero = counters.filter(([, v]) => v != null && v > 0);
  const years = d.powerOnHours != null ? d.powerOnHours / 8766 : null;
  return (
    <div className="px-4 py-2.5 grid grid-cols-[minmax(0,1fr)_auto] md:grid-cols-[minmax(0,2fr)_110px_minmax(0,1.2fr)_minmax(0,1.2fr)_auto] gap-x-4 gap-y-1 items-center text-sm">
      <div className="min-w-0">
        <div className="truncate">
          <span className="font-medium">{d.model ?? d.device}</span>
          <span className="text-xs text-muted-foreground"> · {TYPE_LABEL[d.type]}{d.bytes ? ` · ${fmtBytes(d.bytes)}` : ''}</span>
        </div>
        <div className="text-xs text-muted-foreground truncate" title={[d.device, d.devType, d.serial && `serial ${d.serial}`, d.firmware && `firmware ${d.firmware}`].filter(Boolean).join(' · ')}>
          {d.device}{d.devType ? ` (${d.devType})` : ''}{d.serial ? ` · ${d.serial}` : ''}
          {d.standby && ' · asleep at last check (not woken)'}
        </div>
        {!!d.problems.length && <div className={cn('text-xs mt-0.5', tone)}>{d.problems.join('; ')}</div>}
        {d.error && !d.problems.length && <div className="text-xs mt-0.5 text-muted-foreground">{d.error}</div>}
      </div>
      <span className={cn('hidden md:inline text-xs font-medium', tone)}>
        {d.health === 'failed' ? 'SMART failed' : d.status === 'ok' ? (d.health === 'passed' ? 'Healthy' : 'No SMART verdict') : d.status === 'critical' ? 'Failing' : 'Watch'}
      </span>
      <div className="hidden md:block">
        {d.wearPct != null && d.type !== 'hdd' ? (
          <>
            <div className="text-xs mb-1 tabular-nums">{Math.round(d.wearPct)}% life used</div>
            <PctBar pct={d.wearPct} warn={t?.driveWearWarnPct} crit={t?.driveWearCritPct} />
          </>
        ) : (
          <span className="text-xs text-muted-foreground">{years != null ? `${years < 1 ? `${Math.round(d.powerOnHours! / 24)} days` : `${years.toFixed(1)} years`} powered on` : ''}</span>
        )}
      </div>
      <div className="hidden md:block text-xs text-muted-foreground tabular-nums">
        {d.tempC != null && <span className={tempTone(d.tempC, d.type === 'hdd' ? t?.hddTempWarnC : t?.ssdTempWarnC)}>{Math.round(d.tempC)} °C</span>}
        {d.wearPct != null && years != null && <span> · {years < 1 ? `${Math.round(d.powerOnHours! / 24)}d` : `${years.toFixed(1)}y`} on</span>}
        {nonzero.length > 0 && <div className={d.rising?.length ? 'text-amber-400' : ''}>{nonzero.map(([k, v]) => `${v} ${k}`).join(' · ')}</div>}
      </div>
      <div className="flex justify-end">
        {canAck && !!d.rising?.length && (
          <Button variant="ghost" size="sm" disabled={busy} onClick={onAck} title="You've looked at these counters: only count new errors from now on.">
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCheck className="h-3.5 w-3.5" />} Mark as seen
          </Button>
        )}
      </div>
      <div className="md:hidden col-span-2 text-xs text-muted-foreground">
        {[d.wearPct != null && d.type !== 'hdd' ? `${Math.round(d.wearPct)}% life used` : null, d.tempC != null ? `${Math.round(d.tempC)} °C` : null, ...nonzero.map(([k, v]) => `${v} ${k}`)].filter(Boolean).join(' · ')}
      </div>
    </div>
  );
}

function PoolRow({ p }: { p: HealthPool }) {
  const bad = p.state !== 'ONLINE';
  const warn = !bad && (p.errors > 0 || !!p.dataErrors);
  return (
    <div className="px-4 py-2.5 grid grid-cols-[minmax(0,1fr)_auto] md:grid-cols-[minmax(0,1fr)_110px_minmax(0,1.2fr)_minmax(0,1.2fr)] gap-x-4 gap-y-1 items-center text-sm">
      <div className="min-w-0">
        <div className="font-medium truncate">{p.name}</div>
        {p.scan && <div className="text-xs text-muted-foreground truncate" title={p.scan}>{p.scan}</div>}
        {p.status && <div className={cn('text-xs', bad ? 'text-red-400' : 'text-amber-400')}>{p.status}</div>}
      </div>
      <span className={cn('text-xs font-medium', bad ? 'text-red-400' : warn ? 'text-amber-400' : 'text-emerald-400')}>{p.state}</span>
      <div className="hidden md:block">
        {p.capPct != null && (
          <>
            <div className="text-xs mb-1 tabular-nums">{Math.round(p.capPct)}% full{p.bytes ? ` of ${fmtBytes(p.bytes)}` : ''}</div>
            <PctBar pct={p.capPct} warn={80} crit={90} />
          </>
        )}
      </div>
      <div className={cn('hidden md:block text-xs tabular-nums', p.errors || p.dataErrors ? 'text-amber-400' : 'text-muted-foreground')}>
        {p.dataErrors ?? (p.errors ? `${p.errors} read/write/checksum errors` : 'No errors')}
      </div>
    </div>
  );
}

/** What to install to see more, for a physical Linux box. */
function ToolHints({ m }: { m: HealthMachine }) {
  const tools = m.hardware?.tools;
  if (!tools || tools.virtual) return null;
  const hints: React.ReactNode[] = [];
  if (!tools.smartctl) hints.push(<>Drive health: <code>apt install smartmontools</code></>);
  if (!tools.ipmitool && m.latest?.hw?.powerWatts == null) {
    hints.push(<>Fans, power at the wall and power supplies on servers with a management chip (Dell, Supermicro, HPE): <code>apt install ipmitool</code>. It reads the chip locally, so no iDRAC/iLO licence or network access is needed.</>);
  } else if (tools.ipmitool && !tools.ipmiDevice) {
    hints.push(<>ipmitool is installed but there's no IPMI device. Run <code>modprobe ipmi_devintf ipmi_si</code>; if it still doesn't appear, this machine has no management chip.</>);
  }
  if (!tools.sensors && !m.latest?.hw?.fans?.length) {
    hints.push(<>No temperature sensors found. <code>apt install lm-sensors && sensors-detect --auto</code> loads the board's sensor drivers.</>);
  }
  if (!hints.length) return null;
  return (
    <div className="border-t border-border px-4 py-2.5 text-xs text-muted-foreground space-y-1">
      <p className="font-medium text-foreground/80">See more on this machine</p>
      {hints.map((h, i) => <p key={i} className="[&_code]:text-[11px] [&_code]:bg-muted [&_code]:px-1 [&_code]:rounded">{h}</p>)}
    </div>
  );
}

function versionLess(a: string, b: string): boolean {
  const pa = a.split('.').map((x) => parseInt(x, 10) || 0);
  const pb = b.split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0);
  }
  return false;
}
