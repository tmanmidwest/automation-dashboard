import { useEffect, useMemo, useState } from 'react';
import { Loader2, Save } from 'lucide-react';
import type { AppTimeZoneInfo } from '@cerebro/shared';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/auth/AuthContext';
import { browserTz, setAppTimeZone, tzAbbrev } from '@/lib/timezone';
import { PageHeader } from '@/components/PageHeader';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';

const SOURCE: Record<AppTimeZoneInfo['source'], string> = {
  setting: 'Saved here.',
  env: 'From the container (CEREBRO_TIMEZONE / TZ). Saving here overrides it.',
  default: 'The built-in default. Saving here makes it explicit.',
};

function allZones(): string[] {
  const fn = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf;
  return fn ? fn('timeZone') : ['America/Chicago', 'America/New_York', 'America/Denver', 'America/Los_Angeles', 'UTC'];
}

export function TimeZoneSettings() {
  const { can } = useAuth();
  const writable = can('settings:write');
  const [info, setInfo] = useState<AppTimeZoneInfo | null>(null);
  const [pick, setPick] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const zones = useMemo(allZones, []);
  const mine = browserTz();

  useEffect(() => {
    api.get<AppTimeZoneInfo>('/api/settings/timezone').then((i) => { setInfo(i); setPick(i.timeZone); }).catch(() => {});
  }, []);

  async function save() {
    setBusy(true);
    setMsg(null);
    try {
      const i = await api.put<AppTimeZoneInfo>('/api/settings/timezone', { timeZone: pick });
      setInfo(i);
      setAppTimeZone(i.timeZone);
      setMsg({ ok: true, text: `Saved. Schedules now run in ${i.timeZone} (${i.abbreviation}).` });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiError ? e.message : 'Could not save.' });
    } finally {
      setBusy(false);
    }
  }

  if (!info) return null;
  const preview = pick && pick !== info.timeZone ? new Date().toLocaleString(undefined, { timeZone: pick, dateStyle: 'medium', timeStyle: 'short' }) : null;

  return (
    <>
      <PageHeader title="Time zone" description="The zone every schedule runs in and every time is shown in." />
      <Card className="max-w-2xl">
        <CardHeader>
          <CardTitle>{info.timeZone}</CardTitle>
          <CardDescription>
            Now {info.abbreviation} ({info.offset}) · {new Date(info.now).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })} · {SOURCE[info.source]}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div>
            <Label htmlFor="tz">Time zone</Label>
            <select
              id="tz"
              value={pick}
              disabled={!writable}
              onChange={(e) => setPick(e.target.value)}
              className="mt-1 flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm disabled:opacity-50"
            >
              {!zones.includes(pick) && <option value={pick}>{pick}</option>}
              {zones.map((z) => <option key={z} value={z}>{z}</option>)}
            </select>
            {preview && <p className="text-xs text-muted-foreground mt-1">It's {preview} {tzAbbrev(new Date(), pick)} there now.</p>}
          </div>
          {writable && (
            <div className="flex flex-wrap gap-2">
              <Button onClick={save} disabled={busy || !pick || pick === info.timeZone}>
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Save
              </Button>
              {mine !== pick && <Button variant="ghost" onClick={() => setPick(mine)}>Use this computer's zone ({mine})</Button>}
            </div>
          )}
          {msg && <p className={`text-sm ${msg.ok ? 'text-emerald-500' : 'text-destructive'}`}>{msg.text}</p>}
          <div className="text-sm text-muted-foreground space-y-2 border-t pt-4">
            <p>
              Every schedule stores a clock time, like "daily at 03:00", and runs at that time here: stack backups and their
              retention clean-up (02:30), test restores, repository checks (04:00), Backblaze backups, OS update windows,
              automations, notification quiet hours and the nightly image scan (03:00).
            </p>
            <p>
              Daylight saving is handled. A time the spring change skips (02:30 on that night) runs an hour later, and a time
              the autumn change repeats runs once. Changing the zone keeps each schedule's clock time and moves when it runs.
            </p>
          </div>
        </CardContent>
      </Card>
    </>
  );
}
