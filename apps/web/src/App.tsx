import { lazy, Suspense } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import type { Permission } from '@cerebro/shared';
import { AuthProvider, useAuth } from '@/auth/AuthContext';
import { AppShell } from '@/components/AppShell';
import { Brand } from '@/components/Brand';
import { Login } from '@/pages/Login';
import { Consent } from '@/pages/Consent';
import { Setup } from '@/pages/Setup';
import { Dashboard } from '@/pages/Dashboard';
import { Panel } from '@/pages/Panel';
import { Viewscreen } from '@/pages/Viewscreen';
import { Account } from '@/pages/Account';
import { OverviewResources } from '@/pages/OverviewResources';
import { ConnectorsList } from '@/pages/connectors/ConnectorsList';
import { ConnectorSetup } from '@/pages/connectors/ConnectorSetup';
import { ConnectorDetail } from '@/pages/connectors/ConnectorDetail';
import { Console } from '@/pages/connectors/Console';
import { MonitorsList } from '@/pages/monitors/MonitorsList';
import { MonitorForm } from '@/pages/monitors/MonitorForm';
import { MonitorDetail } from '@/pages/monitors/MonitorDetail';
import { Users } from '@/pages/Users';
import { Logs } from '@/pages/Logs';
import { Timeline } from '@/pages/Timeline';
import { Automations } from '@/pages/Automations';
import { DockerFleet } from '@/pages/DockerFleet';
import { Replicator } from '@/pages/Replicator';
import { StackBackups } from '@/pages/StackBackups';
import { StackMigrate } from '@/pages/StackMigrate';
import { Fabric } from '@/pages/Fabric';
import { Health } from '@/pages/Health';
import { HealthDetail } from '@/pages/HealthDetail';
import { FabricSession } from '@/pages/FabricSession';
import { Computer } from '@/pages/Computer';
import { About } from '@/pages/About';
import { SettingsHome } from '@/pages/settings/SettingsHome';
import { Authentication } from '@/pages/settings/Authentication';
import { Email } from '@/pages/settings/Email';
import { Notifications } from '@/pages/settings/Notifications';
import { ApiTokens } from '@/pages/settings/ApiTokens';
import { Secrets } from '@/pages/settings/Secrets';
import { OAuthClients } from '@/pages/settings/OAuthClients';
import { BackupRestore } from '@/pages/settings/BackupRestore';
import { ComputerSettings } from '@/pages/settings/Computer';
import { Agents } from '@/pages/settings/Agents';
import { AgentEditor } from '@/pages/settings/AgentEditor';
import { Gateway } from '@/pages/Gateway';
import { GatewayEndpoint } from '@/pages/GatewayEndpoint';
import { ZumaSettings } from '@/pages/settings/ZumaSettings';
import { TimeZoneSettings } from '@/pages/settings/TimeZone';

// The map pulls in React Flow + ELK; load it only when someone opens it.
import { ACT_NOW_PERMS } from '@/components/ActNowTile';
const ArchitectureMap = lazy(() => import('@/pages/ArchitectureMap'));
const Posture = lazy(() => import('@/pages/Posture'));
const ActNow = lazy(() => import('@/pages/ActNow'));

function FullscreenBrand() {
  return (
    <div className="min-h-screen grid place-items-center cerebro-aurora">
      <div className="animate-pulse"><Brand className="scale-150" /></div>
    </div>
  );
}

function RequirePerm({ perm, children }: { perm: Permission; children: React.ReactNode }) {
  const { can } = useAuth();
  if (!can(perm)) return <Navigate to="/" replace />;
  return <>{children}</>;
}

/** Act Now: readable with any of its sources' read permissions. */
function RequireAnyPerm({ perms, children }: { perms: Permission[]; children: React.ReactNode }) {
  const { can } = useAuth();
  if (!perms.some(can)) return <Navigate to="/" replace />;
  return <>{children}</>;
}

function Protected({ children }: { children: React.ReactNode }) {
  const { user, loading, needsSetup } = useAuth();
  const location = useLocation();
  if (loading) return <FullscreenBrand />;
  if (needsSetup) return <Navigate to="/setup" replace />;
  if (!user) return <Navigate to={`/login`} state={{ from: location }} replace />;
  return <AppShell>{children}</AppShell>;
}

/** Authenticated, but rendered fullscreen without the AppShell chrome (kiosk). */
function ProtectedBare({ children }: { children: React.ReactNode }) {
  const { user, loading, needsSetup } = useAuth();
  const location = useLocation();
  if (loading) return <FullscreenBrand />;
  if (needsSetup) return <Navigate to="/setup" replace />;
  if (!user) return <Navigate to={`/login`} state={{ from: location }} replace />;
  return <>{children}</>;
}

function Gate({ children }: { children: React.ReactNode }) {
  // For /login and /setup: redirect away if already resolved.
  const { user, loading, needsSetup } = useAuth();
  if (loading) return <FullscreenBrand />;
  if (!needsSetup && user) return <Navigate to="/" replace />;
  return <>{children}</>;
}

/** Old top-level path → its new home under Settings, keeping any ?query and #hash so bookmarks still land. */
function MovedTo({ to }: { to: string }) {
  const { search, hash } = useLocation();
  return <Navigate to={`${to}${search}${hash}`} replace />;
}

function Router() {
  const { needsSetup, loading } = useAuth();
  return (
    <Routes>
      <Route path="/login" element={<Gate>{needsSetup && !loading ? <Navigate to="/setup" replace /> : <Login />}</Gate>} />
      <Route path="/setup" element={<Gate><Setup /></Gate>} />
      {/* OAuth consent — standalone; the page itself bounces to login if unauthenticated. */}
      <Route path="/consent" element={<Consent />} />

      <Route path="/" element={<Protected><Dashboard /></Protected>} />
      <Route path="/panel" element={<ProtectedBare><Panel /></ProtectedBare>} />
      <Route path="/act-now" element={<Protected><RequireAnyPerm perms={ACT_NOW_PERMS}><Suspense fallback={<p className="text-sm text-muted-foreground">Loading…</p>}><ActNow /></Suspense></RequireAnyPerm></Protected>} />
      <Route path="/viewscreen" element={<Protected><RequirePerm perm="connectors:read"><Viewscreen /></RequirePerm></Protected>} />
      <Route path="/overview/:kind" element={<Protected><RequirePerm perm="connectors:read"><OverviewResources /></RequirePerm></Protected>} />
      <Route path="/connectors" element={<Protected><RequirePerm perm="connectors:read"><ConnectorsList /></RequirePerm></Protected>} />
      <Route path="/connectors/new/:connectorId" element={<Protected><RequirePerm perm="connectors:write"><ConnectorSetup /></RequirePerm></Protected>} />
      <Route path="/connectors/:id" element={<Protected><RequirePerm perm="connectors:read"><ConnectorDetail /></RequirePerm></Protected>} />
      <Route path="/connectors/:id/edit" element={<Protected><RequirePerm perm="connectors:write"><ConnectorSetup /></RequirePerm></Protected>} />
      <Route path="/connectors/:id/console/:kind/:resourceId" element={<Protected><RequirePerm perm="connectors:action"><Console /></RequirePerm></Protected>} />
      <Route path="/monitors" element={<Protected><RequirePerm perm="monitors:read"><MonitorsList /></RequirePerm></Protected>} />
      <Route path="/monitors/new" element={<Protected><RequirePerm perm="monitors:write"><MonitorForm /></RequirePerm></Protected>} />
      <Route path="/monitors/:id" element={<Protected><RequirePerm perm="monitors:read"><MonitorDetail /></RequirePerm></Protected>} />
      <Route path="/monitors/:id/edit" element={<Protected><RequirePerm perm="monitors:write"><MonitorForm /></RequirePerm></Protected>} />
      <Route path="/timeline" element={<Protected><RequirePerm perm="logs:read"><Timeline /></RequirePerm></Protected>} />
      <Route path="/automations" element={<Protected><RequirePerm perm="automations:read"><Automations /></RequirePerm></Protected>} />
      <Route path="/map" element={<Protected><RequirePerm perm="connectors:read"><Suspense fallback={<p className="text-sm text-muted-foreground">Loading map…</p>}><ArchitectureMap /></Suspense></RequirePerm></Protected>} />
      <Route path="/posture" element={<Protected><RequirePerm perm="connectors:read"><Suspense fallback={<p className="text-sm text-muted-foreground">Loading posture…</p>}><Posture /></Suspense></RequirePerm></Protected>} />
      <Route path="/docker-fleet" element={<Protected><RequirePerm perm="connectors:read"><DockerFleet /></RequirePerm></Protected>} />
      <Route path="/replicator" element={<Protected><RequirePerm perm="replicator:read"><Replicator /></RequirePerm></Protected>} />
      <Route path="/backups" element={<Protected><RequirePerm perm="backup:read"><StackBackups /></RequirePerm></Protected>} />
      <Route path="/migrate" element={<Protected><RequirePerm perm="backup:read"><StackMigrate /></RequirePerm></Protected>} />
      <Route path="/fabric" element={<Protected><RequirePerm perm="fabric:read"><Fabric /></RequirePerm></Protected>} />
      <Route path="/health" element={<Protected><RequirePerm perm="fabric:read"><Health /></RequirePerm></Protected>} />
      <Route path="/health/:agentId" element={<Protected><RequirePerm perm="fabric:read"><HealthDetail /></RequirePerm></Protected>} />
      <Route path="/fabric/session" element={<ProtectedBare><FabricSession /></ProtectedBare>} />
      <Route path="/computer" element={<Protected><RequirePerm perm="assistant:use"><Computer /></RequirePerm></Protected>} />
      <Route path="/settings" element={<Protected><SettingsHome /></Protected>} />
      <Route path="/settings/users" element={<Protected><RequirePerm perm="users:read"><Users /></RequirePerm></Protected>} />
      <Route path="/settings/logs" element={<Protected><RequirePerm perm="logs:read"><Logs /></RequirePerm></Protected>} />
      <Route path="/settings/about" element={<Protected><About /></Protected>} />
      <Route path="/settings/authentication" element={<Protected><RequirePerm perm="settings:read"><Authentication /></RequirePerm></Protected>} />
      <Route path="/settings/time-zone" element={<Protected><RequirePerm perm="settings:read"><TimeZoneSettings /></RequirePerm></Protected>} />
      <Route path="/settings/email" element={<Protected><RequirePerm perm="settings:read"><Email /></RequirePerm></Protected>} />
      <Route path="/settings/notifications" element={<Protected><RequirePerm perm="settings:read"><Notifications /></RequirePerm></Protected>} />
      <Route path="/settings/secrets" element={<Protected><RequirePerm perm="secrets:read"><Secrets /></RequirePerm></Protected>} />
      <Route path="/settings/api-tokens" element={<Protected><RequirePerm perm="settings:read"><ApiTokens /></RequirePerm></Protected>} />
      <Route path="/settings/oauth-clients" element={<Protected><RequirePerm perm="settings:read"><OAuthClients /></RequirePerm></Protected>} />
      <Route path="/settings/backup" element={<Protected><RequirePerm perm="settings:write"><BackupRestore /></RequirePerm></Protected>} />
      <Route path="/settings/computer" element={<Protected><RequirePerm perm="settings:write"><ComputerSettings /></RequirePerm></Protected>} />
      <Route path="/settings/agents" element={<Protected><RequirePerm perm="agents:manage"><Agents /></RequirePerm></Protected>} />
      <Route path="/settings/agents/:id" element={<Protected><RequirePerm perm="agents:manage"><AgentEditor /></RequirePerm></Protected>} />
      <Route path="/settings/mcp-servers" element={<Navigate to="/gateway" replace />} />
      <Route path="/gateway" element={<Protected><RequirePerm perm="gateway:read"><Gateway /></RequirePerm></Protected>} />
      <Route path="/gateway/endpoints/:slug" element={<Protected><RequirePerm perm="gateway:read"><GatewayEndpoint /></RequirePerm></Protected>} />
      <Route path="/settings/zuma" element={<Protected><RequirePerm perm="agents:manage"><ZumaSettings /></RequirePerm></Protected>} />
      <Route path="/account" element={<Protected><Account /></Protected>} />
      {/* Users, Logs and About used to be top-level; old links redirect to their Settings home. */}
      <Route path="/users" element={<MovedTo to="/settings/users" />} />
      <Route path="/logs" element={<MovedTo to="/settings/logs" />} />
      <Route path="/about" element={<MovedTo to="/settings/about" />} />

      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <Router />
      </BrowserRouter>
    </AuthProvider>
  );
}
