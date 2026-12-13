import { BadRequestException, Injectable, OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { PrismaService } from '../prisma/prisma.service';
import { CryptoService } from '../common/crypto.service';
import { AuditService } from '../logging/audit.service';
import { LoggingService } from '../logging/logging.service';
import type { ConnectorManifest, SecretCategory, SecretCredentialFields, SecretCredentialFieldsResult, SecretHealth, SecretMetaInput, SecretSummary } from '@cerebro/shared';
import { ConnectorRegistry } from '../connectors/connector-registry.service';

/** Who is performing an administrative secret write, for the audit trail. */
export interface ActorCtx {
  actorId?: string | null;
  actorEmail?: string | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Secret kinds whose value is one JSON object (username + password/key/…), not a bare string. */
const STRUCTURED_KINDS = new Set<string>(['git', 'ssh', 'rdp', 'vnc', 'web']);

function parseObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function isJsonObject(value: string): boolean {
  const t = value.trim();
  if (!t.startsWith('{')) return false;
  try {
    const v = JSON.parse(t);
    return !!v && typeof v === 'object' && !Array.isArray(v);
  } catch {
    return false;
  }
}
/** JSON fields of a stored credential that name things rather than hold the secret. */
const NOT_SECRET_FIELD = /^(user(name)?|login|email|host(name)?|domain|url|uri|endpoint|server|port|kind|type|label|name|key_?type|token_?type|scope|scopes|expires(_?(in|at))?|issuer|client_?id|redirect_?uri)$/i;
/** Fields that name an account, also with a prefix ("smtpUser", "from_email", "adminLogin"). */
const ACCOUNT_FIELD = /(user(_?name)?|login|e_?mail|from|sender|upn)$/i;
/** A bare email address is who someone is, not a secret: never redact it as a vault value. */
const EMAIL_ONLY = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
/** Exported for tests: would this credential field/value be redacted as a vault value? */
export function isRedactableVaultValue(field: string | null, value: string): boolean {
  const t = value.trim();
  if (t.length < 8 || EMAIL_ONLY.test(t)) return false;
  if (field !== null && (NOT_SECRET_FIELD.test(field) || ACCOUNT_FIELD.test(field))) return false;
  return true;
}

/** Only re-stamp lastUsedAt if the stored value is older than this (throttle polls). */
const TOUCH_THROTTLE_MS = 5 * 60 * 1000;
/** A secret with an expiry is "due" once it is within this window of expiring. */
const EXPIRY_WARN_DAYS = 14;

/**
 * The vault's single choke point over the Secret + SecretMeta pair. All secret
 * reads and writes funnel through here so that (a) every stored value gains
 * management metadata and (b) reads stamp lastUsedAt. See docs/secrets-vault.md.
 *
 * There is deliberately no method that returns a value to an interactive client
 * — reveal() exists only for server-side consumers (connectors, mail, SSO, …),
 * so reads are NOT audited (that would flood the log on every telemetry poll);
 * only administrative writes are.
 */
@Injectable()
export class SecretsService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
    private readonly logging: LoggingService,
    private readonly moduleRef: ModuleRef,
  ) {}

  async onModuleInit() {
    // Backfill metadata for any secret that predates the vault.
    await this.backfillMeta().catch((err) =>
      this.logging.warn('secrets', `Metadata backfill failed: ${err instanceof Error ? err.message : err}`),
    );
  }

  // ── Read path ───────────────────────────────────────────────────

  /** Decrypt a secret. The ONLY read path. Stamps lastUsedAt (throttled). */
  async reveal(key: string): Promise<string | null> {
    const row = await this.prisma.secret.findUnique({ where: { key } });
    if (!row) return null;
    const value = this.crypto.decrypt(row.ciphertext);
    void this.touch(key);
    return value;
  }

  /**
   * Decrypt a secret for an INTERACTIVE viewer who has just passed a step-up
   * re-auth challenge (see SecretsController.reveal). Unlike {@link reveal}, this
   * IS audited — a human deliberately viewing a plaintext credential is a
   * security-relevant event and must leave a trail. Returns null if absent.
   */
  async revealForActor(key: string, ctx: ActorCtx): Promise<string | null> {
    const row = await this.prisma.secret.findUnique({ where: { key } });
    if (!row) return null;
    const value = this.crypto.decrypt(row.ciphertext);
    void this.touch(key);
    await this.audit.record({
      actorId: ctx.actorId,
      actorEmail: ctx.actorEmail,
      action: 'secret.revealed',
      target: key,
    });
    return value;
  }

  /**
   * Keyed digests of every stored value, as digest → the keys holding it.
   *
   * Lets a caller answer "is this value one of ours?" — has a vault credential
   * been pasted into a stack's `.env`, has a value drifted since a backup — with
   * no plaintext leaving this service. Deliberately does NOT stamp `lastUsedAt`:
   * a background scan touching every secret would make them all look freshly
   * used and turn the rotation metadata into noise.
   *
   * Cached against the vault's own shape (row count + newest write) so a
   * per-backup scan costs one cheap aggregate rather than N decryptions.
   */
  async digestAll(): Promise<Map<string, string[]>> {
    const stamp = await this.prisma.secret.aggregate({ _count: { key: true }, _max: { updatedAt: true } });
    const token = `${stamp._count.key}:${stamp._max.updatedAt?.getTime() ?? 0}`;
    if (this.digestCache && this.digestCache.token === token) return this.digestCache.map;

    const rows = await this.prisma.secret.findMany();
    const map = new Map<string, string[]>();
    for (const row of rows) {
      let value: string;
      try {
        value = this.crypto.decrypt(row.ciphertext);
      } catch {
        continue; // a value encrypted under a previous key can't be matched; skip it
      }
      const digest = this.crypto.valueDigest(value);
      const keys = map.get(digest);
      if (keys) keys.push(row.key);
      else map.set(digest, [row.key]);
    }
    this.digestCache = { token, map };
    return map;
  }

  private digestCache: { token: string; map: Map<string, string[]> } | null = null;

  /**
   * Keyed digests of every secret value Cerebro holds, for redaction (the gateway's call log
   * scrubs any of them it finds; docs/mcp-gateway.md, "Call log privacy"). Unlike
   * {@link digestAll} this also takes the secret fields inside JSON values (a typed
   * credential's password, an OAuth sign-in's access and refresh tokens), but never the
   * names around them (username, host, URL). Only values of 8+ characters. Same cache rule
   * and, like digestAll, no lastUsedAt stamp.
   */
  async redactionDigests(): Promise<Set<string>> {
    const stamp = await this.prisma.secret.aggregate({ _count: { key: true }, _max: { updatedAt: true } });
    const token = `${stamp._count.key}:${stamp._max.updatedAt?.getTime() ?? 0}`;
    if (this.redactionCache && this.redactionCache.token === token) return this.redactionCache.set;

    const rows = await this.prisma.secret.findMany();
    const set = new Set<string>();
    const add = (field: string | null, v: string) => {
      if (isRedactableVaultValue(field, v)) set.add(this.crypto.valueDigest(v.trim()));
    };
    const walk = (v: unknown, depth: number) => {
      if (depth > 4 || !v || typeof v !== 'object') return;
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (typeof x === 'string') add(k, x);
        else walk(x, depth + 1);
      }
    };
    for (const row of rows) {
      let value: string;
      try {
        value = this.crypto.decrypt(row.ciphertext);
      } catch {
        continue;
      }
      const obj = parseObject(value);
      if (obj) walk(obj, 0);
      // A plain value stored under an account-naming key ("smtp.user", "o365.username") is not a secret.
      else add(ACCOUNT_FIELD.test(row.key) ? row.key.split('.').pop()! : null, value);
    }
    this.redactionCache = { token, set };
    return set;
  }

  private redactionCache: { token: string; set: Set<string> } | null = null;

  async has(key: string): Promise<boolean> {
    const row = await this.prisma.secret.findUnique({ where: { key }, select: { key: true } });
    return !!row;
  }

  /** Throttled lastUsedAt stamp — a single write that no-ops when recently touched. */
  private async touch(key: string): Promise<void> {
    const cutoff = new Date(Date.now() - TOUCH_THROTTLE_MS);
    try {
      await this.prisma.secretMeta.updateMany({
        where: { key, OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: cutoff } }] },
        data: { lastUsedAt: new Date() },
      });
    } catch {
      /* last-used tracking is best-effort — never break a credential read */
    }
  }

  // ── Write path ──────────────────────────────────────────────────

  /**
   * Store/replace a secret value and ensure its metadata exists. Bumps
   * rotatedAt (the value changed). Inferred metadata is applied only on first
   * create, so an admin's customized label/policy survives later value writes.
   */
  async set(key: string, plaintext: string, meta?: SecretMetaInput, ctx?: ActorCtx): Promise<void> {
    const ciphertext = this.crypto.encrypt(plaintext);
    const existing = await this.prisma.secretMeta.findUnique({ where: { key } });
    const patch = cleanMeta(meta);

    await this.prisma.$transaction([
      this.prisma.secret.upsert({ where: { key }, update: { ciphertext }, create: { key, ciphertext } }),
      existing
        ? this.prisma.secretMeta.update({ where: { key }, data: { rotatedAt: new Date(), ...patch } })
        : this.prisma.secretMeta.create({ data: { key, ...inferMeta(key), ...patch, rotatedAt: new Date() } }),
    ]);

    if (ctx?.actorId || ctx?.actorEmail) {
      await this.audit.record({
        actorId: ctx.actorId,
        actorEmail: ctx.actorEmail,
        action: existing ? 'secret.rotated' : 'secret.created',
        target: key,
        meta: { category: (patch.category ?? existing?.category ?? inferMeta(key).category) as string },
      });
    }
  }

  /**
   * Rotate from the vault UI. Typed credentials (git/ssh/rdp/vnc/web) are stored as one
   * JSON object, but the Rotate dialog edits it piecewise: a non-JSON `value` replaces
   * just the secret part (password; the private key for a key-based SSH credential;
   * `secret` for git) and `fields` replaces the username/domain/host, keeping every
   * other stored field. A full JSON object `value` still replaces the whole value.
   * If the stored value is no longer a JSON object (e.g. it was overwritten with a bare
   * password), it can be rebuilt here from a username + new password.
   */
  async rotate(
    key: string,
    value: string | undefined,
    fields: SecretCredentialFields | undefined,
    meta?: SecretMetaInput,
    ctx?: ActorCtx,
  ): Promise<void> {
    const existing = await this.prisma.secretMeta.findUnique({ where: { key }, select: { kind: true } });
    const kind = meta?.kind ?? existing?.kind ?? 'generic';
    const hasValue = typeof value === 'string' && value.length > 0;
    if (!existing || !STRUCTURED_KINDS.has(kind) || (hasValue && isJsonObject(value!))) {
      if (hasValue) return this.set(key, value!, meta, ctx);
      return this.updateMeta(key, meta ?? {}, ctx);
    }
    const parsed = parseObject(await this.reveal(key));
    const merged: Record<string, unknown> = { ...(parsed ?? {}) };
    if (fields) {
      if (typeof fields.username === 'string') {
        const u = fields.username.trim();
        if (!u && kind !== 'vnc') throw new BadRequestException('A username is required.');
        if (u) merged.username = u;
        else delete merged.username;
      }
      if (kind === 'rdp' && fields.domain !== undefined) {
        const d = (fields.domain ?? '').trim();
        if (d) merged.domain = d;
        else delete merged.domain;
      }
      if (kind === 'git' && typeof fields.host === 'string' && fields.host.trim()) merged.host = fields.host.trim();
    }
    if (hasValue) {
      if (kind === 'git') {
        merged.secret = value;
      } else if (kind === 'ssh' && /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(value!)) {
        merged.privateKey = value;
        delete merged.password;
        if (fields?.passphrase) merged.passphrase = fields.passphrase;
        else delete merged.passphrase;
      } else {
        merged.password = value;
        if (kind === 'ssh') {
          delete merged.privateKey;
          delete merged.passphrase;
        }
      }
    }
    if (!parsed) {
      // Rebuilding a broken credential: it must end up complete, not half-filled.
      const secretField = kind === 'git' ? 'secret' : 'password';
      const missing = (kind !== 'vnc' && !merged.username) || (!hasValue);
      if (missing) {
        throw new BadRequestException(
          `The stored value is no longer a valid ${kind.toUpperCase()} credential. ` +
            `Enter the ${kind === 'vnc' ? '' : 'username and the '}${secretField === 'secret' ? 'token' : 'password'} to rebuild it.`,
        );
      }
    }
    if (!hasValue && !fields) return this.updateMeta(key, meta ?? {}, ctx);
    return this.set(key, JSON.stringify(merged), meta, ctx);
  }

  /**
   * The non-secret fields of a typed credential (username, RDP domain, git host),
   * for the Rotate dialog. Never returns the password, key, passphrase, token or TOTP seed.
   */
  async credentialFields(key: string): Promise<SecretCredentialFieldsResult> {
    const meta = await this.prisma.secretMeta.findUnique({ where: { key }, select: { kind: true } });
    if (!meta || !STRUCTURED_KINDS.has(meta.kind)) throw new BadRequestException('Not a typed credential.');
    const parsed = parseObject(await this.reveal(key));
    if (!parsed) return { valid: false };
    const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
    const out: SecretCredentialFieldsResult = { valid: true, username: str(parsed.username) ?? '' };
    if (meta.kind === 'rdp') out.domain = str(parsed.domain) ?? '';
    if (meta.kind === 'git') out.host = str(parsed.host) ?? '';
    if (meta.kind === 'ssh') out.sshMethod = str(parsed.privateKey) ? 'key' : 'password';
    return out;
  }

  /** Edit metadata only — never touches the value or rotatedAt. */
  async updateMeta(key: string, meta: SecretMetaInput, ctx?: ActorCtx): Promise<void> {
    if (!(await this.has(key))) return;
    const patch = cleanMeta(meta);
    const existing = await this.prisma.secretMeta.findUnique({ where: { key } });
    if (existing) {
      await this.prisma.secretMeta.update({ where: { key }, data: patch });
    } else {
      await this.prisma.secretMeta.create({ data: { key, ...inferMeta(key), ...patch } });
    }
    if (ctx?.actorId || ctx?.actorEmail) {
      await this.audit.record({
        actorId: ctx.actorId,
        actorEmail: ctx.actorEmail,
        action: 'secret.meta_updated',
        target: key,
      });
    }
  }

  /** Delete a secret and its metadata. */
  async remove(key: string, ctx?: ActorCtx): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.secret.deleteMany({ where: { key } }),
      this.prisma.secretMeta.deleteMany({ where: { key } }),
    ]);
    if (ctx?.actorId || ctx?.actorEmail) {
      await this.audit.record({
        actorId: ctx.actorId,
        actorEmail: ctx.actorEmail,
        action: 'secret.deleted',
        target: key,
      });
    }
  }

  // ── Listing / health ────────────────────────────────────────────

  /** All vault entries as metadata-only summaries (never the value). */
  async list(): Promise<SecretSummary[]> {
    const [secrets, metas, connectors, agents, mcpServers] = await Promise.all([
      this.prisma.secret.findMany({ select: { key: true, updatedAt: true } }),
      this.prisma.secretMeta.findMany(),
      this.prisma.connectorInstance
        .findMany({ select: { id: true, name: true, connectorId: true } })
        .catch(() => null),
      this.prisma.assistantAgent.findMany({ select: { id: true, name: true, isDefault: true } }).catch(() => null),
      this.prisma.mcpServer.findMany({ select: { id: true, name: true } }).catch(() => null),
    ]);
    const metaByKey = new Map(metas.map((m) => [m.key, m]));
    const instances = new Map((connectors ?? []).map((c) => [c.id, c]));
    const manifests = this.connectorManifests();
    return secrets
      .map((s) => {
        const meta = metaByKey.get(s.key);
        const summary = this.toSummary(s.key, meta, s.updatedAt);
        const autoLabel = !meta?.label || meta.label === inferMeta(s.key).label;
        const assistantOwner = resolveAssistantOwner(s.key, agents, mcpServers);
        if (assistantOwner) {
          // Agent and MCP keys embed an opaque id; name the owner instead (a custom label wins).
          summary.owner = assistantOwner.owner;
          summary.orphaned = assistantOwner.orphaned || undefined;
          if (autoLabel) summary.label = assistantOwner.label;
          return summary;
        }
        if (!s.key.startsWith('connector:') || !summary.owningConnectorId) return summary;

        // Connector secrets are keyed `connector:<id>:<field>` and the backfill
        // stores the opaque id as their label. Resolve the owning connector so
        // the vault shows e.g. "Home Proxmox · Token secret" instead — but only
        // replace the label when it's still the auto-generated one, so an
        // admin's custom label always wins.
        const field = s.key.split(':')[2] ?? 'secret';
        const instance = instances.get(summary.owningConnectorId);
        if (instance) {
          const manifest = manifests.get(instance.connectorId);
          const fieldLabel = manifest?.configFields.find((f) => f.key === field)?.label ?? humanize(field);
          summary.connector = { name: instance.name, type: instance.connectorId, typeName: manifest?.name ?? null, fieldLabel };
          if (autoLabel) summary.label = `${instance.name} · ${fieldLabel}`;
        } else if (connectors) {
          // Only call it orphaned when the instance lookup actually succeeded.
          summary.orphaned = true;
          if (autoLabel) summary.label = `Deleted connector · ${humanize(field)}`;
        }
        return summary;
      })
      .sort((a, b) => a.category.localeCompare(b.category) || a.label.localeCompare(b.label));
  }

  /**
   * Connector manifests by id, for friendly connector/field names. Resolved
   * lazily via ModuleRef: ConnectorsModule imports this module, so a direct
   * injection would form a cycle. Best-effort — empty if unavailable.
   */
  private connectorManifests(): Map<string, ConnectorManifest> {
    try {
      const registry = this.moduleRef.get(ConnectorRegistry, { strict: false });
      return new Map(registry.manifests().map((m) => [m.id, m]));
    } catch {
      return new Map();
    }
  }

  /** Entries whose rotation policy makes them due or expired (for the reminder cron). */
  async dueForRotation(): Promise<SecretSummary[]> {
    return (await this.list()).filter((s) => s.health !== 'ok');
  }

  private toSummary(
    key: string,
    meta: {
      label: string;
      description: string | null;
      kind: string;
      category: string;
      owningConnectorId: string | null;
      rotateAfterDays: number | null;
      expiresAt: Date | null;
      lastUsedAt: Date | null;
      rotatedAt: Date;
      createdAt: Date;
    } | undefined,
    fallbackTs: Date,
  ): SecretSummary {
    const inferred = inferMeta(key);
    const rotatedAt = meta?.rotatedAt ?? fallbackTs;
    const expiresAt = meta?.expiresAt ?? null;
    const rotateAfterDays = meta?.rotateAfterDays ?? null;
    const ageDays = Math.floor((Date.now() - rotatedAt.getTime()) / DAY_MS);
    return {
      key,
      label: meta?.label ?? inferred.label,
      description: meta?.description ?? null,
      kind: (meta?.kind ?? 'generic') as SecretSummary['kind'],
      category: (meta?.category ?? inferred.category) as SecretCategory,
      owningConnectorId: meta?.owningConnectorId ?? inferred.owningConnectorId ?? null,
      rotateAfterDays,
      expiresAt: expiresAt?.toISOString() ?? null,
      lastUsedAt: meta?.lastUsedAt?.toISOString() ?? null,
      rotatedAt: rotatedAt.toISOString(),
      createdAt: (meta?.createdAt ?? fallbackTs).toISOString(),
      health: computeHealth(ageDays, rotateAfterDays, expiresAt),
      ageDays,
    };
  }

  /** Create metadata rows for any secret that lacks one (idempotent). */
  private async backfillMeta(): Promise<void> {
    const [secrets, metas] = await Promise.all([
      this.prisma.secret.findMany({ select: { key: true } }),
      this.prisma.secretMeta.findMany({ select: { key: true } }),
    ]);
    const have = new Set(metas.map((m) => m.key));
    const missing = secrets.filter((s) => !have.has(s.key));
    if (missing.length === 0) return;
    await this.prisma.secretMeta.createMany({
      data: missing.map((s) => ({ key: s.key, ...inferMeta(s.key) })),
      skipDuplicates: true,
    });
    await this.logging.info('secrets', `Backfilled metadata for ${missing.length} vault entries.`);
  }
}

// ── Pure helpers ──────────────────────────────────────────────────

function computeHealth(ageDays: number, rotateAfterDays: number | null, expiresAt: Date | null): SecretHealth {
  const now = Date.now();
  if (expiresAt && expiresAt.getTime() <= now) return 'expired';
  if (rotateAfterDays != null && ageDays >= rotateAfterDays) return 'due';
  if (expiresAt && expiresAt.getTime() - now <= EXPIRY_WARN_DAYS * DAY_MS) return 'due';
  return 'ok';
}

/** Strip undefined keys; coerce expiresAt string → Date so Prisma accepts it. */
function cleanMeta(meta?: SecretMetaInput): Record<string, unknown> {
  if (!meta) return {};
  const out: Record<string, unknown> = {};
  if (meta.label !== undefined) out.label = meta.label;
  if (meta.description !== undefined) out.description = meta.description;
  if (meta.kind !== undefined) out.kind = meta.kind;
  if (meta.category !== undefined) out.category = meta.category;
  if (meta.rotateAfterDays !== undefined) out.rotateAfterDays = meta.rotateAfterDays;
  if (meta.expiresAt !== undefined) out.expiresAt = meta.expiresAt ? new Date(meta.expiresAt) : null;
  return out;
}

/**
 * Owner of a Computer agent API key, MCP server credential or the Zuma credential, resolved
 * against the live rows. Null for other keys. `orphaned` only when the lookup succeeded.
 */
function resolveAssistantOwner(
  key: string,
  agents: { id: string; name: string; isDefault: boolean }[] | null,
  servers: { id: string; name: string }[] | null,
): { owner: NonNullable<SecretSummary['owner']> | null; label: string; orphaned: boolean } | null {
  if (key === 'zuma.credential') {
    return { owner: { kind: 'zuma', name: 'Saviynt Zuma', href: '/settings/zuma' }, label: 'Saviynt Zuma credential', orphaned: false };
  }
  const agentMatch = key === 'assistant.apiKey' ? null : /^assistant\.agent\.([^.]+)\.apiKey$/.exec(key);
  if (key === 'assistant.apiKey' || agentMatch) {
    const agent = agents?.find((a) => (agentMatch ? a.id === agentMatch[1] : a.isDefault));
    if (agent) {
      return {
        owner: { kind: 'agent', name: agent.name, href: `/settings/agents/${agent.id}` },
        label: `${agent.name} · Computer agent API key`,
        orphaned: false,
      };
    }
    return { owner: null, label: 'Deleted Computer agent · API key', orphaned: agents !== null };
  }
  const mcpMatch = /^mcp\.([^.]+)\.credential$/.exec(key);
  if (mcpMatch) {
    const server = servers?.find((s) => s.id === mcpMatch[1]);
    if (server) {
      return {
        owner: { kind: 'mcp', name: server.name, href: '/settings/mcp-servers' },
        label: `${server.name} · MCP server credential`,
        orphaned: false,
      };
    }
    return { owner: null, label: 'Deleted MCP server · credential', orphaned: servers !== null };
  }
  return null;
}

/** Infer a label + category from a secret's key naming convention. */
function inferMeta(key: string): { label: string; category: SecretCategory; owningConnectorId?: string } {
  if (key.startsWith('connector:')) {
    const [, connectorId, field] = key.split(':');
    return {
      label: `Connector ${connectorId ?? ''} · ${field ?? 'secret'}`.trim(),
      category: 'connector',
      owningConnectorId: connectorId,
    };
  }
  if (key.startsWith('fabric/')) {
    return { label: humanize(key), category: 'fabric' };
  }
  if (key === 'smtp.password') return { label: 'SMTP password', category: 'notification' };
  if (key.startsWith('notify.')) return { label: humanize(key), category: 'notification' };
  if (key === 'oauth:jwtSecret') return { label: 'OAuth signing key', category: 'api' };
  if (key === 'assistant.apiKey') return { label: 'Computer API key · default agent', category: 'api' };
  if (key === 'zuma.credential') return { label: 'Saviynt Zuma credential', category: 'api' };
  if (key.startsWith('mcp.')) {
    const id = key.split('.')[1];
    return { label: `MCP server credential · ${id ?? ''}`.trim(), category: 'api' };
  }
  if (key.startsWith('assistant.agent.')) {
    const id = key.split('.')[2];
    return { label: `Computer API key · agent ${id ?? ''}`.trim(), category: 'api' };
  }
  if (key.startsWith('idp:')) {
    const id = key.split(':')[1];
    return { label: `SSO client secret · ${id ?? ''}`.trim(), category: 'api' };
  }
  return { label: humanize(key), category: 'manual' };
}

function humanize(key: string): string {
  // Split camelCase too, so `secretAccessKey` reads "Secret access key".
  const s = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[.:_]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}
