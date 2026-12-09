import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import type { GatewayPrivacyStatus } from '@cerebro/shared';
import { PrismaService } from '../../prisma/prisma.service';
import { SecretsService } from '../../secrets/secrets.service';
import { CryptoService } from '../../common/crypto.service';
import { SettingsService } from '../../settings/settings.service';
import { DEFAULT_PII, SECRET_RULES_VERSION, redactVersion, scrubDeep, scrubText, type PiiSwitches, type ScrubOptions } from './secret-rules';

const SETTINGS_KEY = 'gateway.settings';
const CACHE_MS = 60_000;
const BATCH = 1000;
const MAX_BATCHES = 500;

/** The personal-data switches from stored gateway settings, defaults filled in. */
export function parsePii(raw: unknown): PiiSwitches {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof PiiSwitches, unknown>>;
  const pick = (k: keyof PiiSwitches) => (typeof r[k] === 'boolean' ? (r[k] as boolean) : DEFAULT_PII[k]);
  return { cards: pick('cards'), ssn: pick('ssn'), phone: pick('phone'), email: pick('email') };
}

/** One call's worth of scrubbing: counts what it removed and knows the version to stamp. */
export class Scrubber {
  count = 0;
  constructor(
    readonly version: number,
    private readonly opts: ScrubOptions,
  ) {}

  text(s: string): string;
  text(s: string | null | undefined): string | null | undefined;
  text(s: string | null | undefined): string | null | undefined {
    if (typeof s !== 'string' || !s) return s;
    const r = scrubText(s, this.opts);
    this.count += r.count;
    return r.text;
  }

  deep<T>(v: T): T {
    if (v === null || v === undefined) return v;
    const r = scrubDeep(v, this.opts);
    this.count += r.count;
    return r.value as T;
  }
}

/**
 * Scrubs secrets (and the personal data switched on) out of everything the gateway keeps
 * about a call: the call log's argument preview and message, gateway warnings in the server
 * log, and audit entries (docs/mcp-gateway.md, "Call log privacy"). Rows written before the
 * current rule set are re-scrubbed nightly and on demand.
 */
@Injectable()
export class GatewayRedactor {
  private readonly logger = new Logger(GatewayRedactor.name);
  private vault: { set: Set<string>; at: number } | null = null;
  private pii: { value: PiiSwitches; at: number } | null = null;
  private running = false;
  private lastRun: GatewayPrivacyStatus['lastRun'] = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly secrets: SecretsService,
    private readonly crypto: CryptoService,
    private readonly settings: SettingsService,
  ) {}

  /** Forget cached settings (after they change). */
  invalidate(): void {
    this.pii = null;
  }

  async piiSwitches(): Promise<PiiSwitches> {
    if (this.pii && Date.now() - this.pii.at < CACHE_MS) return this.pii.value;
    const raw = (await this.settings.get<{ redactPii?: unknown }>(SETTINGS_KEY).catch(() => undefined)) ?? {};
    const value = parsePii(raw.redactPii);
    this.pii = { value, at: Date.now() };
    return value;
  }

  private async vaultSet(): Promise<Set<string> | null> {
    if (this.vault && Date.now() - this.vault.at < CACHE_MS) return this.vault.set;
    try {
      const set = await this.secrets.redactionDigests();
      this.vault = { set, at: Date.now() };
      return set;
    } catch (err) {
      this.logger.warn(`vault digests unavailable, scrubbing without them: ${String(err)}`);
      return this.vault?.set ?? null;
    }
  }

  /** The detector's options right now: personal-data switches and the vault lookup. */
  async scrubOptions(): Promise<ScrubOptions> {
    const [pii, vault] = await Promise.all([this.piiSwitches(), this.vaultSet()]);
    const isVaultValue = vault && vault.size ? (s: string) => vault.has(this.crypto.valueDigest(s)) : undefined;
    return { pii, isVaultValue };
  }

  /** A scrubber for one call (or one batch). */
  async scrubber(): Promise<Scrubber> {
    const opts = await this.scrubOptions();
    return new Scrubber(redactVersion(opts.pii), opts);
  }

  async status(): Promise<GatewayPrivacyStatus> {
    const pii = await this.piiSwitches();
    const version = redactVersion(pii);
    const pending = await this.prisma.gatewayCall.count({ where: { redactVersion: { not: version } } });
    return { rulesVersion: SECRET_RULES_VERSION, version, pending, running: this.running, lastRun: this.lastRun, redactPii: pii };
  }

  /** Nightly, after the retention cleanup (3:30): re-scrub rows from older rule sets. */
  @Cron('0 45 3 * * *')
  async nightly(): Promise<void> {
    await this.rescrub().catch((err) => this.logger.warn(`call-log re-scrub failed: ${String(err)}`));
  }

  /** Starts a re-scrub in the background unless one is running. */
  startRescrub(): boolean {
    if (this.running) return false;
    void this.rescrub().catch((err) => this.logger.warn(`call-log re-scrub failed: ${String(err)}`));
    return true;
  }

  /** Re-applies the current rules to every call-log row stamped with another version. */
  async rescrub(): Promise<{ scanned: number; changed: number }> {
    if (this.running) return { scanned: 0, changed: 0 };
    this.running = true;
    const started = Date.now();
    let scanned = 0;
    let changed = 0;
    try {
      for (let b = 0; b < MAX_BATCHES; b++) {
        const s = await this.scrubber();
        const rows = await this.prisma.gatewayCall.findMany({
          where: { redactVersion: { not: s.version } },
          select: { id: true, argsPreview: true, errorText: true, redactions: true },
          orderBy: { id: 'asc' },
          take: BATCH,
        });
        if (!rows.length) break;
        const untouched: string[] = [];
        const updates: Prisma.PrismaPromise<unknown>[] = [];
        for (const row of rows) {
          const before = s.count;
          const args = row.argsPreview === null ? null : s.deep(row.argsPreview);
          const errorText = s.text(row.errorText);
          const n = s.count - before;
          if (n === 0) {
            untouched.push(row.id);
            continue;
          }
          changed++;
          updates.push(
            this.prisma.gatewayCall.update({
              where: { id: row.id },
              data: {
                ...(args === null ? {} : { argsPreview: args as Prisma.InputJsonValue }),
                errorText,
                redactions: row.redactions + n,
                redactVersion: s.version,
              },
            }),
          );
        }
        if (untouched.length) updates.push(this.prisma.gatewayCall.updateMany({ where: { id: { in: untouched } }, data: { redactVersion: s.version } }));
        await this.prisma.$transaction(updates);
        scanned += rows.length;
      }
      if (scanned) this.logger.log(`Re-scrubbed ${scanned} gateway call-log rows (${changed} changed).`);
      this.lastRun = { at: new Date().toISOString(), scanned, changed, ms: Date.now() - started };
      return { scanned, changed };
    } finally {
      this.running = false;
    }
  }
}
