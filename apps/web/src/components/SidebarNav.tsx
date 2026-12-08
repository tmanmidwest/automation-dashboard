import { NavLink, useNavigate } from 'react-router-dom';
import {
  LayoutDashboard,
  Puzzle,
  Activity,
  History,
  Settings,
  LogOut,
  MonitorPlay,
  Video,
  Zap,
  Ship,
  Boxes,
  Cpu,
  Radio,
  Archive,
  HardDriveUpload,
  Network,
  HeartPulse,
  ShieldAlert,
  ListChecks,
  Waypoints,
} from 'lucide-react';
import { ACT_NOW_PERMS, TIER_STRIPE, useActNowSummary } from './ActNowTile';
import type { Permission } from '@cerebro/shared';
import { useAuth } from '@/auth/AuthContext';
import { Button } from './ui/button';
import { cn } from '@/lib/utils';

interface NavItem {
  to: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  perm?: Permission;
  /** Shown when the user holds any of these. */
  anyPerm?: Permission[];
  code: string;
}

const NAV: NavItem[] = [
  { to: '/', label: 'Dashboard', icon: LayoutDashboard, code: '01-000' },
  { to: '/act-now', label: 'Act Now', icon: ListChecks, anyPerm: ACT_NOW_PERMS, code: '01-ACT' },
  { to: '/computer', label: 'Computer', icon: Cpu, perm: 'assistant:use', code: '01-CMP' },
  { to: '/gateway', label: 'MCP Gateway', icon: Waypoints, perm: 'gateway:read', code: '01-MCP' },
  { to: '/connectors', label: 'Connectors', icon: Puzzle, perm: 'connectors:read', code: '02-114' },
  { to: '/map', label: 'Architecture Map', icon: Network, perm: 'connectors:read', code: '02-MAP' },
  { to: '/posture', label: 'Posture', icon: ShieldAlert, perm: 'connectors:read', code: '02-SEC' },
  { to: '/docker-fleet', label: 'Docker Fleet', icon: Ship, perm: 'connectors:read', code: '02-DKR' },
  { to: '/replicator', label: 'App Replicator', icon: Boxes, perm: 'replicator:read', code: '02-REP' },
  { to: '/backups', label: 'Stack Backups', icon: Archive, perm: 'backup:read', code: '02-BAK' },
  { to: '/migrate', label: 'Stack Migrate', icon: HardDriveUpload, perm: 'backup:read', code: '02-MIG' },
  { to: '/health', label: 'Health', icon: HeartPulse, perm: 'fabric:read', code: '02-HLT' },
  { to: '/fabric', label: 'Fabric', icon: Radio, perm: 'fabric:read', code: '02-FAB' },
  { to: '/viewscreen', label: 'Viewscreen', icon: Video, perm: 'connectors:read', code: '03-CAM' },
  { to: '/monitors', label: 'Monitors', icon: Activity, perm: 'monitors:read', code: '04-256' },
  { to: '/timeline', label: "Ship's Log", icon: History, perm: 'logs:read', code: '06-LOG' },
  { to: '/automations', label: 'Automations', icon: Zap, perm: 'automations:read', code: '06-AUT' },
  // Users, Logs and About live under Settings; everyone can open Settings (About needs no permission).
  { to: '/settings', label: 'Settings', icon: Settings, code: '07-640' },
  { to: '/panel', label: 'Panel', icon: MonitorPlay, code: '09-KSK' },
];

/**
 * The LCARS pill nav, shared by the desktop rail and the mobile drawer.
 * When `collapsed`, pills render as an icon-only rail. `onNavigate` fires on
 * any link click (used to close the mobile drawer).
 */
export function SidebarNav({
  collapsed = false,
  onNavigate,
}: {
  collapsed?: boolean;
  onNavigate?: () => void;
}) {
  const { user, logout, can } = useAuth();
  const navigate = useNavigate();
  const items = NAV.filter((i) => (!i.perm || can(i.perm)) && (!i.anyPerm || i.anyPerm.some(can)));
  const actNow = useActNowSummary(ACT_NOW_PERMS.some(can));
  const worst = actNow && ([1, 2, 3, 4] as const).find((t) => actNow.counts[t] > 0);

  return (
    <div className="flex flex-col gap-1.5 h-full min-h-0">
      <nav className="flex-1 flex flex-col gap-1.5 overflow-y-auto pr-0.5">
        {items.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            end={item.to === '/'}
            onClick={onNavigate}
            title={collapsed ? item.label : undefined}
            className={cn('lcars-pill relative', collapsed && 'lcars-pill--collapsed')}
          >
            {({ isActive }) => (
              <>
                {/* data-active drives the LCARS active fill; NavLink's render-prop gives us isActive */}
                <span
                  aria-hidden
                  className="absolute inset-0 rounded-[inherit] pointer-events-none"
                  data-active={isActive}
                  style={isActive ? { background: 'hsl(var(--primary))' } : undefined}
                />
                <item.icon className={cn('h-5 w-5 shrink-0 relative z-10', isActive && 'text-[hsl(222_47%_8%)]')} />
                {item.to === '/act-now' && !!actNow?.total && worst && (
                  <span aria-label={`${actNow.total} to act on`}
                    className={cn('relative z-10 rounded-full px-1.5 min-w-[1.25rem] text-center text-[0.65rem] font-semibold tabular-nums text-white', TIER_STRIPE[worst], collapsed && 'absolute -top-1 -right-1')}>
                    {actNow.total}
                  </span>
                )}
                {!collapsed && (
                  <span className={cn('relative z-10 flex-1 truncate', isActive && 'text-[hsl(222_47%_8%)]')}>
                    {item.label}
                  </span>
                )}
                {!collapsed && (
                  <span
                    className={cn(
                      'relative z-10 text-[0.6rem] tracking-wider tabular-nums opacity-55',
                      isActive && 'text-[hsl(222_47%_8%)]',
                    )}
                  >
                    {item.code}
                  </span>
                )}
              </>
            )}
          </NavLink>
        ))}
      </nav>

      {/* Account + sign out cap */}
      <div className="flex flex-col gap-1.5">
        {!collapsed && (
          <NavLink
            to="/account"
            onClick={onNavigate}
            className="rounded-[0_18px_18px_0] bg-card border border-border/60 px-4 py-2 hover:bg-muted/60 transition-colors"
          >
            <p className="text-sm font-medium truncate">{user?.displayName}</p>
            <p className="text-xs text-muted-foreground truncate">{user?.roleName} · account</p>
          </NavLink>
        )}
        <Button
          variant="ghost"
          size={collapsed ? 'icon' : 'default'}
          className={cn('text-muted-foreground', collapsed ? 'w-full' : 'w-full justify-start')}
          title={collapsed ? 'Sign out' : undefined}
          onClick={async () => {
            onNavigate?.();
            await logout();
            navigate('/login');
          }}
        >
          <LogOut className="h-4 w-4" />
          {!collapsed && 'Sign out'}
        </Button>
      </div>
    </div>
  );
}
