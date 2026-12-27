import { BadRequestException, Injectable } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, readFile, writeFile, access, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix, resolve, sep } from 'node:path';
import { SecretsService } from '../secrets/secrets.service';
import { assertSafeGitUrl, assertSafeGitRef, gitSafeEnv } from '../common/git-safety';
import type { GitCredential, IntrospectRepoInput, IntrospectResult, ReplicatorVariable, ReplicatorStarter } from '@cerebro/shared';
import { introspectCompose, parseDotenv, envFileVariables, mergeEnvFileVars } from './compose-introspect';
import { composeBuilds } from './compose-builds';
import { parseLsRemote, pickRefCommit } from './git-refs';
import {
  detectGeneratedCompose, dockerfileStarterCompose, UNDETECTED_REPO_MESSAGE, STARTERS_FOUND_MESSAGE,
  COMPOSE_LIKE_RE, DOCKERFILE_LIKE_RE, BUILD_ROOT_MARKERS, type GeneratedCompose,
} from './source-detect';

/** Standard compose filenames to auto-detect when no explicit path is given. */
const COMPOSE_CANDIDATES = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'];

/**
 * Suffixes to try for a declared `env_file:` target. The real file is nearly always
 * gitignored, so what the repo actually commits is a sample alongside it.
 */
const ENV_SAMPLE_SUFFIXES = ['', '.example', '.sample', '.template', '.dist'];

/**
 * Committed env files to look for when compose declares no `env_file:` — compose
 * auto-loads a `.env` next to the compose file, so a repo documenting that file
 * is describing variables the app expects just as much as an explicit declaration.
 */
const ENV_FALLBACKS = ['.env.example', '.env.sample', '.env.template', '.env.dist', 'example.env', 'env.example'];

/** Starter scan bounds: how deep, how many entries, how many suggestions. */
const STARTER_MAX_DEPTH = 4;
const STARTER_MAX_ENTRIES = 20_000;
const STARTER_MAX_RESULTS = 12;
/** Folders never worth descending into for a starter (dependencies, build output, VCS). */
const STARTER_SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', 'dist', 'build', 'target', '.next', '.nuxt', '__pycache__', '.venv', 'venv', '.tox', 'bower_components']);

/** Cap on a pasted compose file. */
const PASTED_COMPOSE_MAX_BYTES = 256 * 1024;

/** Guard rails on a repo-supplied env file: it's untrusted content. */
const ENV_FILE_MAX_BYTES = 256 * 1024;
const ENV_FILE_MAX_VARS = 300;

/**
 * Reads an app's compose file straight from its Git repo (a shallow clone into a
 * temp dir, private repos authenticated with a vault Git credential) and derives
 * the variable/port schema. Runs at register time, before a deploy target is
 * chosen, so it clones locally on the Cerebro host rather than over SSH. See
 * docs/app-replicator.md.
 */
@Injectable()
export class RepoIntrospectService {
  constructor(private readonly secrets: SecretsService) {}

  /**
   * Read a pasted compose file (an app with no Git repo). There's no source tree to
   * build from, so a `build:` that needs files is refused up front rather than failing
   * at deploy (a self-contained inline Dockerfile is fine; see compose-builds.ts).
   */
  introspectText(compose: string): IntrospectResult {
    const text = String(compose ?? '').replace(/\r\n/g, '\n');
    if (!text.trim()) throw new BadRequestException('Paste a compose file.');
    if (Buffer.byteLength(text) > PASTED_COMPOSE_MAX_BYTES) {
      throw new BadRequestException(`The compose file is larger than ${Math.round(PASTED_COMPOSE_MAX_BYTES / 1024)}KB.`);
    }
    // An inline Dockerfile that needs no files (e.g. Cerebro's "Patch the base image")
    // builds anywhere; a build from source files needs the repo.
    const needsSource = composeBuilds(text).filter((b) => !b.selfContained);
    if (needsSource.length) {
      throw new BadRequestException(
        `This compose builds an image from source files (${needsSource.map((b) => `${b.service} ${b.why}`).join('; ')}), and a pasted compose has no source folder. ` +
        'Register the app from its Git repo instead, or replace that build: with the "image:" it produces.',
      );
    }
    const parsed = introspectCompose(text);
    if (!parsed.services.length) throw new BadRequestException('No services found — the compose needs a top-level "services:" block.');
    const warnings = [...parsed.warnings];
    if (/^\s*-\s*["']?\.{1,2}\//m.test(text)) {
      warnings.push('Relative bind mounts (./…) resolve to this deployment\'s folder on the Docker host, beside the compose file Cerebro writes there.');
    }
    return {
      variables: parsed.variables,
      fixedPorts: parsed.fixedPorts,
      services: parsed.services,
      composePath: 'pasted compose',
      usesGeneratedCompose: false,
      envFiles: [],
      warnings,
    };
  }

  async introspect(input: IntrospectRepoInput): Promise<IntrospectResult> {
    if (input.compose != null) return this.introspectText(input.compose);
    const gitUrl = assertSafeGitUrl(input.gitUrl ?? '');
    const ref = assertSafeGitRef(input.gitRef);

    const cred = await this.resolveCred(input.gitCredKey);
    const workdir = await mkdtemp(join(tmpdir(), 'cerebro-replicator-'));
    const credFile = join(workdir, '.gitcred');
    const repoDir = join(workdir, 'repo');

    try {
      const env = gitSafeEnv({
        ...process.env,
        GIT_TERMINAL_PROMPT: '0', // never block on an interactive auth prompt
        GIT_ASKPASS: '/bin/true',
      });
      const helper = cred ? ['-c', `credential.helper=store --file=${credFile}`] : [];
      if (cred?.secret) {
        const host = cred.host?.trim() || hostFromUrl(gitUrl);
        const line = `https://${encodeURIComponent(cred.username || 'x-access-token')}:${encodeURIComponent(cred.secret)}@${host}\n`;
        await writeFile(credFile, line, { mode: 0o600 });
      }

      const cloned = await this.cloneAt(helper, gitUrl, ref, repoDir, workdir, env);
      const refWarnings = cloned.warning ? [cloned.warning] : [];
      const resolvedRef = cloned.ref !== ref ? cloned.ref : undefined;
      const found = await this.locateCompose(repoDir, input.gitPath);

      // Nothing runnable as-is: hand back what the repo does hold, so the operator
      // can pick a starter instead of hitting a dead end.
      if (found.starters) {
        return {
          variables: [], fixedPorts: [], services: [], composePath: '', usesGeneratedCompose: false, envFiles: [],
          warnings: [...refWarnings, found.starters.length ? STARTERS_FOUND_MESSAGE : UNDETECTED_REPO_MESSAGE],
          resolvedRef,
          needsStarter: true,
          starters: found.starters,
        };
      }

      if (found.composePath) {
        const text = await readFile(found.composeAbs, 'utf8');
        const parsed = introspectCompose(text);
        const envs = await this.readEnvFiles(repoDir, found.composePath, parsed.envFiles);
        // A compose that bind-mounts the source tree is a dev setup (hot reload against
        // the checkout), not something to replicate. When the repo also ships a root
        // Dockerfile, offer that as the production alternative.
        const devCompose = looksLikeDevCompose(text);
        const offerDockerfile = devCompose && !input.gitPath?.trim() && (await exists(join(repoDir, 'Dockerfile')));
        return {
          variables: mergeEnvFileVars(parsed.variables, envs.variables),
          fixedPorts: parsed.fixedPorts,
          services: parsed.services,
          composePath: found.composePath,
          usesGeneratedCompose: false,
          envFiles: envs.files,
          warnings: [
            ...refWarnings,
            ...(devCompose ? [`"${found.composePath}" looks like a development setup — it mounts the repo's source into the container${offerDockerfile ? '. The repo also has a Dockerfile; use it below to deploy a production build instead' : ''}.`] : []),
            ...parsed.warnings, ...envs.warnings,
          ],
          resolvedRef,
          ...(offerDockerfile ? { starters: [{ kind: 'dockerfile' as const, path: 'Dockerfile' }] } : {}),
        };
      }

      // No compose file — Cerebro generates one (from the Dockerfile, or a
      // recognized layout like WordPress) and writes it at deploy time.
      // A committed .env.example isn't imported here: the generated compose has no
      // env_file, so those keys would never reach the container. The operator can
      // still add them as extra variables per deployment.
      const gen = found.generated!;
      const parsed = introspectCompose(gen.compose);
      return {
        variables: parsed.variables,
        fixedPorts: parsed.fixedPorts,
        services: parsed.services,
        composePath: `docker-compose.yml (generated: ${gen.kind})`,
        usesGeneratedCompose: true,
        envFiles: [],
        warnings: [...refWarnings, gen.warning, ...parsed.warnings],
        resolvedRef,
        generatedCompose: gen.compose,
      };
    } catch (err) {
      const msg = redact(err instanceof Error ? err.message : 'Failed to read the repository.', cred);
      throw err instanceof BadRequestException ? new BadRequestException(msg) : new BadRequestException(`Could not introspect the repo: ${msg}`);
    } finally {
      await rm(workdir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Read the app's env file(s) out of the clone and derive variables from them.
   *
   * Which file: every path the compose declares via `env_file:` (each tried as-is
   * and then with a sample suffix, since the real file is normally gitignored),
   * or — when compose declares none — the committed `.env.example`-style file
   * beside the compose or at the repo root, which is what compose's own auto-loaded
   * `.env` would have contained.
   *
   * Everything here is repo-controlled content, so paths are resolved and confined
   * to the clone, files are size-capped, and the variable count is capped.
   */
  private async readEnvFiles(
    repoDir: string,
    composePath: string,
    declared: string[],
  ): Promise<{ variables: ReplicatorVariable[]; files: string[]; warnings: string[] }> {
    const composeDir = posix.dirname(composePath.split(sep).join('/'));
    const rel = (p: string) => posix.normalize(composeDir === '.' ? p : posix.join(composeDir, p));
    const warnings: string[] = [];
    const files: string[] = [];
    let variables: ReplicatorVariable[] = [];

    const candidates = declared.length
      ? declared.map((d) => ({ declared: d, tries: ENV_SAMPLE_SUFFIXES.map((sfx) => rel(d) + sfx) }))
      : [{ declared: null, tries: [...ENV_FALLBACKS.map(rel), ...(composeDir === '.' ? [] : ENV_FALLBACKS)] }];

    for (const c of candidates) {
      let found: string | null = null;
      for (const t of c.tries) {
        const abs = this.insideRepo(repoDir, t);
        if (abs && (await exists(abs))) { found = t; break; }
      }
      if (!found) {
        if (c.declared) {
          warnings.push(
            `The compose file reads "${c.declared}" via env_file:, but neither it nor a sample of it is committed — add those variables by hand so Cerebro can write them.`,
          );
        }
        continue;
      }
      const abs = this.insideRepo(repoDir, found)!;
      const text = await readFile(abs, 'utf8').catch(() => null);
      if (text == null) continue;
      if (Buffer.byteLength(text) > ENV_FILE_MAX_BYTES) {
        warnings.push(`Skipped "${found}" — it is larger than ${Math.round(ENV_FILE_MAX_BYTES / 1024)}KB.`);
        continue;
      }
      const entries = parseDotenv(text);
      if (!entries.length) continue;
      files.push(found);
      variables = mergeEnvFileVars(variables, envFileVariables(entries.slice(0, ENV_FILE_MAX_VARS), found));
      if (entries.length > ENV_FILE_MAX_VARS) {
        warnings.push(`"${found}" declares ${entries.length} variables; only the first ${ENV_FILE_MAX_VARS} were imported.`);
      }

      // Cerebro writes exactly one file — `.env` beside the compose, which is both
      // the compose default and the usual `env_file:` target. When the compose
      // reads somewhere else, the values are still collected (they're the app's
      // real settings) but say plainly that they land in `.env`, not there.
      if (c.declared && rel(c.declared) !== rel('.env')) {
        warnings.push(
          `The compose reads "${c.declared}", but Cerebro only ever writes ".env" beside the compose file — the values you set for the variables imported from "${found}" land there, so they take effect only if the repo also loads ".env".`,
        );
      }
    }

    if (files.length) {
      const secrets = variables.filter((v) => v.secret).length;
      warnings.push(
        `Imported ${variables.length} variable(s) from ${files.join(', ')}${secrets ? ` (${secrets} flagged secret — supply a value per deployment; the sample value is never reused)` : ''}.`,
      );
    }
    return { variables, files, warnings };
  }

  /**
   * Resolve a repo-relative path to an absolute one, or null when it escapes the
   * clone — compose content is untrusted, so `env_file: ../../etc/passwd` must not
   * be readable.
   */
  private insideRepo(repoDir: string, relPath: string): string | null {
    if (posix.isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath)) return null;
    const base = resolve(repoDir);
    const abs = resolve(base, relPath);
    return abs === base || abs.startsWith(base + sep) ? abs : null;
  }

  /**
   * Shallow-clone the repo and return the raw compose file text — what the ECS
   * target needs to translate the compose into a Fargate task definition (the
   * register-time introspector only returns the derived variable schema). A repo
   * with no compose yields Cerebro's generated one — the Docker target writes that
   * beside the checkout at deploy time. See
   * docs/app-replicator-ecs-target.md.
   */
  async fetchComposeText(input: IntrospectRepoInput): Promise<{ text: string; composePath: string; usesGeneratedCompose: boolean }> {
    const gitUrl = assertSafeGitUrl(input.gitUrl ?? '');
    const ref = assertSafeGitRef(input.gitRef);
    const cred = await this.resolveCred(input.gitCredKey);
    const workdir = await mkdtemp(join(tmpdir(), 'cerebro-ecs-compose-'));
    const credFile = join(workdir, '.gitcred');
    const repoDir = join(workdir, 'repo');
    try {
      const env = gitSafeEnv({ ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/bin/true' });
      const helper = cred ? ['-c', `credential.helper=store --file=${credFile}`] : [];
      if (cred?.secret) {
        const host = cred.host?.trim() || hostFromUrl(gitUrl);
        const line = `https://${encodeURIComponent(cred.username || 'x-access-token')}:${encodeURIComponent(cred.secret)}@${host}\n`;
        await writeFile(credFile, line, { mode: 0o600 });
      }
      await this.cloneAt(helper, gitUrl, ref, repoDir, workdir, env);
      const found = await this.locateCompose(repoDir, input.gitPath);
      if (found.starters) throw new BadRequestException(UNDETECTED_REPO_MESSAGE);
      if (found.composePath) {
        const text = await readFile(found.composeAbs, 'utf8');
        return { text, composePath: found.composePath, usesGeneratedCompose: false };
      }
      return { text: found.generated!.compose, composePath: `docker-compose.yml (generated: ${found.generated!.kind})`, usesGeneratedCompose: true };
    } catch (err) {
      const msg = redact(err instanceof Error ? err.message : 'Failed to read the repository.', cred);
      throw err instanceof BadRequestException ? new BadRequestException(msg) : new BadRequestException(`Could not read the compose file: ${msg}`);
    } finally {
      await rm(workdir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Shallow-clone `gitUrl` at `ref` into `repoDir`. A commit SHA can't be
   * `--branch`'d, so it falls back to a full clone + checkout. A branch/tag name
   * the remote simply doesn't have — most often the form's "main" default on a
   * repo whose branch is "master", like WordPress — is not worth a full clone of
   * the whole history: the remote's default branch is used instead, with a
   * warning, and returned so the caller can store the real ref.
   */
  private async cloneAt(
    helper: string[], gitUrl: string, ref: string, repoDir: string, workdir: string, env: NodeJS.ProcessEnv,
  ): Promise<{ ref: string; warning: string | null }> {
    const shallow = (r: string) => this.git([...helper, 'clone', '--depth', '1', ...(r ? ['--branch', r] : []), '--', gitUrl, repoDir], workdir, env);
    try {
      await shallow(ref);
      return { ref, warning: null };
    } catch (err) {
      if (!ref) throw err;
      await rm(repoDir, { recursive: true, force: true }).catch(() => {});
      if (!/^[0-9a-f]{7,40}$/i.test(ref)) {
        const listed = await this.git([...helper, 'ls-remote', '--heads', '--tags', '--', gitUrl, ref], workdir, env).catch(() => null);
        if (listed != null && !listed.trim()) {
          const head = await this.git([...helper, 'ls-remote', '--symref', '--', gitUrl, 'HEAD'], workdir, env).catch(() => '');
          // The remote's answer is untrusted: only a plain branch name goes back into git.
          const def = head.match(/^ref:\s+refs\/heads\/([A-Za-z0-9._\/]+)\s+HEAD/m)?.[1];
          if (!def || def.startsWith('-') || def.includes('..')) throw new BadRequestException(`The repo has no branch or tag named "${ref}".`);
          await shallow(def);
          return { ref: def, warning: `The repo has no "${ref}" branch or tag, so its default branch "${def}" was used instead.` };
        }
      }
      await this.git([...helper, 'clone', '--', gitUrl, repoDir], workdir, env);
      await this.git(['-C', repoDir, 'checkout', ref], workdir, env);
      return { ref, warning: null };
    }
  }

  /**
   * Find the compose file in a clone: the explicit path when one is given (and
   * must exist), else a standard filename at the root. An explicit path naming a
   * Dockerfile gets a generated compose that builds it. With no compose at all,
   * fall back to a generated one for a recognized layout; failing that, return
   * the sample/nested compose files and Dockerfiles the repo does hold, as
   * starters for the operator to pick from.
   */
  private async locateCompose(repoDir: string, gitPath?: string | null): Promise<
    | { composePath: string; composeAbs: string; generated?: undefined; starters?: undefined }
    | { composePath: null; composeAbs?: undefined; generated: GeneratedCompose; starters?: undefined }
    | { composePath: null; composeAbs?: undefined; generated?: undefined; starters: ReplicatorStarter[] }
  > {
    const explicit = gitPath?.trim().replace(/^\/+/, '');
    if (explicit) {
      // gitPath is operator input: resolve it and refuse anything outside the clone.
      const root = resolve(repoDir);
      const abs = resolve(root, explicit);
      if (!abs.startsWith(root + sep) || !(await exists(abs))) {
        throw new BadRequestException(`No file at "${explicit}" in the repo.`);
      }
      const rel = abs.slice(root.length + 1).split(sep).join('/');
      if (DOCKERFILE_LIKE_RE.test(posix.basename(rel))) {
        const text = await readFile(abs, 'utf8');
        return { composePath: null, generated: dockerfileStarterCompose(rel, await this.buildContextFor(root, rel), text) };
      }
      return { composePath: explicit, composeAbs: abs };
    }
    for (const c of COMPOSE_CANDIDATES) {
      if (await exists(join(repoDir, c))) return { composePath: c, composeAbs: join(repoDir, c) };
    }
    const generated = await detectGeneratedCompose({
      has: (p) => exists(join(repoDir, p)),
      read: (p) => readFile(join(repoDir, p), 'utf8').catch(() => null),
    });
    if (generated) return { composePath: null, generated };
    return { composePath: null, starters: await this.findStarters(repoDir) };
  }

  /**
   * Build context for a Dockerfile picked from a subfolder: that folder when it
   * holds its own project manifest (a monorepo app), else the repo root.
   */
  private async buildContextFor(root: string, dockerfileRel: string): Promise<string> {
    const dir = posix.dirname(dockerfileRel);
    if (dir === '.') return '.';
    const names = await readdir(join(root, ...dir.split('/'))).catch(() => [] as string[]);
    const isRoot = BUILD_ROOT_MARKERS.some((m) => (m.startsWith('*') ? names.some((n) => n.endsWith(m.slice(1))) : names.includes(m)));
    return isRoot ? dir : '.';
  }

  /**
   * Walk the clone (bounded depth and size, skipping dependency/build folders and
   * never following symlinks) for compose-like files and Dockerfiles. Compose
   * files come first, then shallower paths.
   */
  private async findStarters(repoDir: string): Promise<ReplicatorStarter[]> {
    const out: ReplicatorStarter[] = [];
    let seen = 0;
    const walk = async (rel: string, depth: number): Promise<void> => {
      if (depth > STARTER_MAX_DEPTH || seen > STARTER_MAX_ENTRIES) return;
      const entries = await readdir(rel ? join(repoDir, ...rel.split('/')) : repoDir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (++seen > STARTER_MAX_ENTRIES) return;
        const path = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (!STARTER_SKIP_DIRS.has(e.name)) await walk(path, depth + 1);
        } else if (e.isFile()) {
          if (COMPOSE_LIKE_RE.test(e.name)) out.push({ kind: 'compose', path });
          else if (DOCKERFILE_LIKE_RE.test(e.name)) out.push({ kind: 'dockerfile', path });
        }
      }
    };
    await walk('', 0);
    const depthOf = (p: string) => p.split('/').length;
    return out
      .sort((x, y) => (x.kind === y.kind ? 0 : x.kind === 'compose' ? -1 : 1) || depthOf(x.path) - depthOf(y.path) || x.path.localeCompare(y.path))
      .slice(0, STARTER_MAX_RESULTS);
  }

  /**
   * The current commit at the tip of a repo's ref, without cloning
   * (`git ls-remote`). Used by the update-check sweep to tell whether a
   * deployment's repo has moved ahead of its deployed commit. Asks for the ref and
   * its peeled form (`<ref>^{}`) so an annotated tag resolves to its commit, not the
   * tag object (pickRefCommit). Returns null on any failure (unreachable/auth) —
   * the caller treats that as "no update".
   */
  async remoteCommit(input: { gitUrl: string; gitRef?: string | null; gitCredKey?: string | null }): Promise<string | null> {
    let ref: string;
    try { ref = assertSafeGitRef(input.gitRef) || 'HEAD'; } catch { return null; }
    const out = await this.lsRemote(input, ref === 'HEAD' ? ['HEAD'] : [ref, `${ref}^{}`]);
    return out == null ? null : pickRefCommit(out, ref);
  }

  /**
   * Every tag name in the repo (`git ls-remote --tags --refs`, no clone), for the
   * "newer release" check on apps pinned to a version tag. Null on any failure.
   */
  async remoteTags(input: { gitUrl: string; gitCredKey?: string | null }): Promise<string[] | null> {
    const out = await this.lsRemote(input, [], ['--tags', '--refs']);
    return out == null ? null : parseLsRemote(out).map((r) => r.ref);
  }

  /** `git ls-remote [flags] <url> [patterns…]` with the app's stored credential; null on failure. */
  private async lsRemote(input: { gitUrl: string; gitCredKey?: string | null }, patterns: string[], flags: string[] = []): Promise<string | null> {
    let gitUrl: string;
    try { gitUrl = assertSafeGitUrl(input.gitUrl); } catch { return null; }
    const cred = await this.resolveCred(input.gitCredKey);
    const workdir = await mkdtemp(join(tmpdir(), 'cerebro-lsremote-'));
    const credFile = join(workdir, '.gitcred');
    try {
      const env = gitSafeEnv({ ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/bin/true' });
      const helper = cred ? ['-c', `credential.helper=store --file=${credFile}`] : [];
      if (cred?.secret) {
        const host = cred.host?.trim() || hostFromUrl(gitUrl);
        const line = `https://${encodeURIComponent(cred.username || 'x-access-token')}:${encodeURIComponent(cred.secret)}@${host}\n`;
        await writeFile(credFile, line, { mode: 0o600 });
      }
      // `--` ends options, so a pattern can never be read as a flag.
      return await this.git([...helper, 'ls-remote', ...flags, '--', gitUrl, ...patterns], workdir, env);
    } catch {
      return null;
    } finally {
      await rm(workdir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async resolveCred(credKey?: string | null): Promise<GitCredential | null> {
    if (!credKey) return null;
    const raw = await this.secrets.reveal(credKey).catch(() => null);
    if (!raw) return null;
    try { return JSON.parse(raw) as GitCredential; } catch { return { secret: raw }; }
  }

  /**
   * Run git (never a shell) with a hard timeout. Repo URLs and refs reach it only
   * as discrete argv entries, already checked by git-safety.
   */
  private git(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile('git', args, { cwd, env, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || stdout || err.message).toString().trim()));
        else resolve(stdout.toString());
      });
    });
  }
}

/**
 * Does a compose file bind-mount the repo itself (`.:/app`, `./:/src`, `../:/x`)?
 * That's the hallmark of a local dev compose — the container runs against the
 * working tree — rather than one meant to run a built image.
 */
function looksLikeDevCompose(text: string): boolean {
  return /^\s*-\s*["']?\.{1,2}\/?:\//m.test(text);
}

async function exists(p: string): Promise<boolean> {
  return access(p).then(() => true).catch(() => false);
}

function hostFromUrl(url: string): string {
  try { return new URL(url).host; } catch { return url.match(/^https?:\/\/([^/]+)/i)?.[1] ?? ''; }
}

function redact(text: string, cred: GitCredential | null): string {
  if (!cred?.secret) return text;
  return (text || '').split(cred.secret).join('***');
}
