import type {
  Connector,
  ConnectorContext,
  ConnectorManifest,
  ConnectorDetailGroup,
  ConnectorDetailItem,
  ConnectorResource,
  ConnectorResourceDetail,
  ConnectorResourceKind,
  TestConnectionResult,
} from '@cerebro/shared';
import { PortainerApi, type PortainerAuth, stackStatusName, stackTypeName, shortGitRef } from './portainer-api';

const STACK_KIND = 'stack';
const ENDPOINT_KIND = 'environment';

const KINDS: ConnectorResourceKind[] = [
  { id: STACK_KIND, label: 'Stacks', deletable: false, actions: [] },
  { id: ENDPOINT_KIND, label: 'Environments', deletable: false, actions: [] },
];

const ENDPOINT_TYPES: Record<number, string> = {
  1: 'Docker', 2: 'Docker agent', 3: 'Azure', 4: 'Edge agent', 5: 'Kubernetes', 6: 'Kubernetes agent', 7: 'Kubernetes edge agent',
};

function asBool(v: unknown): boolean {
  return v === true || v === 'true' || v === 1 || v === '1';
}

/**
 * Portainer. It exists so App Replicator can import the stacks still deployed
 * through Portainer (docs/portainer-import.md): it lists environments and
 * stacks, and the importer reads each stack's compose + env through it. The only
 * writes are an adopt in place you confirm (delete that one stack in Portainer)
 * and its rollback (create it again).
 */
export class PortainerConnector implements Connector {
  manifest: ConnectorManifest = {
    id: 'portainer',
    name: 'Portainer',
    description:
      'Read the stacks and environments of a Portainer instance, so App Replicator can import them (compose from the web editor, env values and Git settings). Cerebro changes nothing in Portainer, except when you adopt a stack in place: then it deletes that one stack there (and puts it back if the adopt fails).',
    version: '0.2.1',
    icon: 'portainer',
    configFields: [
      {
        key: 'baseUrl',
        label: 'Portainer URL',
        type: 'url',
        required: true,
        placeholder: 'https://portainer.lan:9443',
        help: 'The address you open Portainer at, including the port (9443 for HTTPS, 9000 for HTTP).',
      },
      {
        key: 'apiToken',
        label: 'Access token',
        type: 'password',
        secret: true,
        required: true,
        help: 'In Portainer: click your user name → My account → Access tokens → Add access token. Use an admin user so every stack is visible.',
      },
      {
        key: 'insecureSkipVerify',
        label: 'Accept self-signed certificate',
        type: 'boolean',
        required: false,
        default: false,
        help: 'Turn on only if Portainer uses its built-in self-signed certificate (HTTPS on :9443 unless you gave it your own).',
      },
    ],
    resourceKinds: KINDS,
    operations: [],
    help: {
      overview:
        'Lists your Portainer environments and stacks. Its main job is feeding App Replicator → Import from Portainer, which turns a Portainer stack into an App Replicator app.',
      setupSteps: [
        'Sign in to Portainer as an admin.',
        'Click your user name (top right) → My account → Access tokens → Add access token.',
        'Name it "cerebro", create it, and copy the token (it is shown once).',
        'Paste it below with the Portainer URL.',
      ],
      requiredPermissions: [
        'The token acts as its user. An admin user sees every stack; a non-admin only sees the stacks it has access to.',
        'Cerebro only reads, except during an adopt in place you confirm by typing the stack name: it deletes that stack in Portainer, and creates it again if the adopt rolls back.',
      ],
      referenceLinks: [
        { label: 'Portainer API access tokens', url: 'https://docs.portainer.io/api/access' },
      ],
      notes:
        'Stack env values come back from Portainer in plain text, so the import review screen sorts secret-looking ones into Cerebro\'s vault. To deploy an imported stack, the host it runs on must also be added to Cerebro as a Docker connector with SSH.',
    },
  };

  private authFrom(ctx: ConnectorContext): PortainerAuth {
    return {
      baseUrl: String(ctx.config.baseUrl ?? ''),
      apiToken: String(ctx.config.apiToken ?? ''),
      insecureSkipVerify: asBool(ctx.config.insecureSkipVerify),
    };
  }

  api(ctx: ConnectorContext): PortainerApi {
    return new PortainerApi(this.authFrom(ctx));
  }

  async testConnection(ctx: ConnectorContext): Promise<TestConnectionResult> {
    const api = this.api(ctx);
    try {
      const status = await api.status();
      const stacks = await api.stacks();
      const version = status.Version;
      return {
        ok: true,
        message: `Connected to Portainer${version ? ` ${version}` : ''} — ${stacks.length} stack(s) visible.`,
        details: { ...(version ? { version } : {}), stacks: String(stacks.length) },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Connection failed.';
      ctx.log('warn', `Portainer connection test failed: ${message}`);
      return { ok: false, message };
    }
  }

  async listResources(ctx: ConnectorContext, kind: string): Promise<ConnectorResource[]> {
    const api = this.api(ctx);
    if (kind === ENDPOINT_KIND) {
      const eps = await api.endpoints();
      return eps.map((e) => ({
        id: String(e.Id),
        kind,
        name: e.Name,
        status: e.Status === 1 ? 'up' : e.Status === 2 ? 'down' : 'unknown',
        details: { type: ENDPOINT_TYPES[e.Type ?? 0] ?? 'Unknown', url: e.URL ?? null },
      })).sort((a, b) => a.name.localeCompare(b.name));
    }
    if (kind === STACK_KIND) {
      const [stacks, eps] = await Promise.all([api.stacks(), api.endpoints().catch(() => [])]);
      const epName = new Map(eps.map((e) => [e.Id, e.Name]));
      return stacks.map((s) => ({
        id: String(s.Id),
        kind,
        name: s.Name,
        status: stackStatusName(s.Status) === 'active' ? 'running' : stackStatusName(s.Status) === 'inactive' ? 'stopped' : 'unknown',
        details: {
          type: stackTypeName(s.Type),
          environment: epName.get(s.EndpointId) ?? `#${s.EndpointId}`,
          source: s.GitConfig?.URL ? `git ${s.GitConfig.URL} @ ${shortGitRef(s.GitConfig.ReferenceName)}` : 'web editor',
          envVars: s.Env?.length ?? 0,
        },
        tags: { type: stackTypeName(s.Type) },
      })).sort((a, b) => a.name.localeCompare(b.name));
    }
    return [];
  }

  /** The side panel for one stack or environment. Reads only; env values stay hidden. */
  async describeResource(ctx: ConnectorContext, kind: string, resourceId: string): Promise<ConnectorResourceDetail> {
    const api = this.api(ctx);
    const id = Number(resourceId);
    if (!Number.isInteger(id)) throw new Error(`Not a Portainer id: ${resourceId}`);
    const when = (t?: number) => (t ? new Date(t * 1000).toLocaleString('en-US', { timeZone: process.env.TZ || 'America/Chicago' }) : '—');

    if (kind === STACK_KIND) {
      const [s, eps, compose] = await Promise.all([api.stack(id), api.endpoints().catch(() => []), api.stackFile(id).catch(() => '')]);
      const ep = eps.find((e) => e.Id === s.EndpointId);
      const status = stackStatusName(s.Status) === 'active' ? 'running' : stackStatusName(s.Status) === 'inactive' ? 'stopped' : 'unknown';
      const overview: ConnectorDetailItem[] = [
        { label: 'Status', value: status, variant: 'status' },
        { label: 'Type', value: stackTypeName(s.Type) },
        ep
          ? { label: 'Environment', value: ep.Name, to: { kind: ENDPOINT_KIND, id: String(ep.Id) } }
          : { label: 'Environment', value: `#${s.EndpointId} (not visible to this token)`, variant: 'warn' },
        { label: 'Stack id', value: String(s.Id), variant: 'mono' },
        { label: 'Created', value: when(s.CreationDate) },
        { label: 'Updated', value: when(s.UpdateDate) },
      ];
      if (s.ProjectPath) overview.push({ label: "Portainer's folder", value: s.ProjectPath, variant: 'mono' });
      const groups: ConnectorDetailGroup[] = [{ title: 'Overview', items: overview }];
      groups.push({
        title: 'Source',
        items: s.GitConfig?.URL
          ? [
              { label: 'Git repo', value: s.GitConfig.URL, variant: 'link' },
              { label: 'Ref', value: shortGitRef(s.GitConfig.ReferenceName), variant: 'mono' },
              { label: 'Compose file', value: s.GitConfig.ConfigFilePath || s.EntryPoint || 'docker-compose.yml', variant: 'mono' },
              { label: 'Private repo', value: s.GitConfig.Authentication ? 'yes' : 'no' },
            ]
          : [{ label: 'Compose', value: 'Web editor / upload' }],
      });
      const env = (s.Env ?? []).map((e) => String(e?.name ?? '')).filter(Boolean);
      groups.push({
        title: `Environment variables (${env.length})`,
        items: env.length ? env.map((name) => ({ label: name, value: '••••••', variant: 'mono' as const })) : [{ label: 'None', value: '' }],
      });
      return {
        id: String(s.Id), kind, name: s.Name, status, groups,
        code: compose.trim() ? [{ title: 'Compose', language: 'yaml', content: compose }] : undefined,
      };
    }

    if (kind === ENDPOINT_KIND) {
      const [eps, stacks] = await Promise.all([api.endpoints(), api.stacks().catch(() => [])]);
      const ep = eps.find((e) => e.Id === id);
      if (!ep) throw new Error(`Portainer has no environment ${id} visible to this token.`);
      const status = ep.Status === 1 ? 'up' : ep.Status === 2 ? 'down' : 'unknown';
      const url = String(ep.URL ?? '');
      const local = !url || url.startsWith('unix:') || url.startsWith('npipe:');
      const mine = stacks.filter((s) => s.EndpointId === id).sort((a, b) => a.Name.localeCompare(b.Name));
      const groups: ConnectorDetailGroup[] = [
        {
          title: 'Overview',
          items: [
            { label: 'Status', value: status, variant: 'status' },
            { label: 'Type', value: ENDPOINT_TYPES[ep.Type ?? 0] ?? 'Unknown' },
            { label: 'Where', value: local ? "Portainer's own host" : 'Remote host' },
            ...(url ? [{ label: 'URL', value: url, variant: 'mono' as const }] : []),
            ...(ep.PublicURL ? [{ label: 'Public URL', value: ep.PublicURL, variant: 'mono' as const }] : []),
            { label: 'Environment id', value: String(ep.Id), variant: 'mono' },
          ],
        },
        {
          title: `Stacks (${mine.length})`,
          items: mine.length
            ? mine.map((s) => ({
                label: s.Name,
                value: stackStatusName(s.Status) === 'active' ? 'running' : stackStatusName(s.Status) === 'inactive' ? 'stopped' : 'unknown',
                to: { kind: STACK_KIND, id: String(s.Id) },
              }))
            : [{ label: 'None', value: '' }],
        },
      ];
      return { id: String(ep.Id), kind, name: ep.Name, status, groups };
    }

    throw new Error(`Unknown Portainer resource kind: ${kind}`);
  }

  async performAction(): Promise<{ ok: boolean; message: string }> {
    return { ok: false, message: 'The Portainer connector is read-only.' };
  }
}
