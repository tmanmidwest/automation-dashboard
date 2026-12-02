import { Link } from 'react-router-dom';
import { useAuth } from '@/auth/AuthContext';
import { tzAbbrev, useAppTimeZone } from '@/lib/timezone';

/** "Times are Central time (America/Chicago, CST)." — under every schedule picker. */
export function TimeZoneNote({ className, children }: { className?: string; children?: React.ReactNode }) {
  const tz = useAppTimeZone();
  const { can } = useAuth();
  return (
    <p className={className ?? 'text-xs text-muted-foreground'}>
      Times are in {tz} ({tzAbbrev(new Date(), tz)}), daylight saving handled.
      {can('settings:write') && <> <Link to="/settings/time-zone" className="underline underline-offset-2">Change</Link>.</>}
      {children ? <> {children}</> : null}
    </p>
  );
}
