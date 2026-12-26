import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix } from 'node:path';
import { shq, type BoxExec } from '../box/boxes';
import { parseBoxName } from '../box/name';
import { OutputLimitError, type Shell, type ShellResult } from '../ports/shell';
import { MIB } from '../shared';

export const MAX_BUNDLE_BYTES = 500 * MIB;
/** A directory extra's tar stream. */
const MAX_EXTRA_BYTES = 500 * MIB;
/** Host git output: refs, counts, a diffstat bounded by --stat-count. */
const MAX_GIT_STDOUT_BYTES = 16 * MIB;
const DIFFSTAT_FILES = 200;
const GIT_TIMEOUT_MS = 10 * 60_000;
const STALE_TEMP_MS = 24 * 3600_000;
const NO_NEW_COMMITS_EXIT = 3;
/** Paths under the home dir an extra may neither be, be in, nor contain. */
const SECRET_PATHS = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.tarfa',
  '.config/tarfa-box',
  '.local/share/tarfa-box',
  '.config/Bitwarden CLI',
  '.claude',
  '.claude.json',
  '.netrc',
  '.git-credentials',
  '.config/gh',
  '.docker',
  '.kube',
  '.npmrc',
  '.pypirc',
  '.config/gcloud',
];
const BOX_WORK = '/work';
/** Launch data for the box's entrypoint, out of /work so the agent's repository never sees it. */
export const BOX_CONTROL = '/home/agent/.tarfa-box';
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// Every host git call runs with these: box data must never run a hook, a monitor or a transport.
export const SAFE_CONFIG = [
  'core.hooksPath=/dev/null',
  'core.fsmonitor=false',
  'core.quotePath=true',
  'transfer.fsckObjects=true',
  'fetch.fsckObjects=true',
  'receive.fsckObjects=true',
  'protocol.allow=never',
  'protocol.file.allow=always',
  'gc.auto=0',
  'core.bigFileThreshold=50m',
].flatMap((kv) => ['-c', kv]);

export interface Extra {
  hostPath: string;
  boxPath: string;
}

/** What claude starts with in the box. Empty or absent parts are left out of its argv. */
export interface Launch {
  brief: string;
  model?: string;
  name?: string;
  notes?: string;
}

/** The box HEAD has nothing the recorded base lacks. */
export class NoNewCommitsError extends Error {
  constructor(readonly box: string) {
    super(`no new commits in box ${box}`);
    this.name = 'NoNewCommitsError';
  }
}

export interface FetchResult {
  ref: string;
  commits: number;
  diffstat: string;
}

export function hostEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    ...extra,
  };
}

interface ExecOptions {
  input?: Buffer;
  env?: Record<string, string>;
}

/** Runs a host command with box-proof git settings, its stdout bounded. */
function exec(host: Shell, cmd: string, args: readonly string[], opts: ExecOptions & { maxStdoutBytes?: number } = {}): Promise<ShellResult> {
  return host.run(cmd, args, {
    input: opts.input,
    env: hostEnv(opts.env),
    timeoutMs: GIT_TIMEOUT_MS,
    maxStdoutBytes: opts.maxStdoutBytes ?? MAX_GIT_STDOUT_BYTES,
  });
}

function git(host: Shell, repo: string, args: readonly string[], opts?: ExecOptions): Promise<ShellResult> {
  return exec(host, 'git', ['-C', repo, ...SAFE_CONFIG, ...args], opts);
}

/** Parses `host:box`, split at the first colon. */
export function parseExtra(spec: string): Extra {
  const i = spec.indexOf(':');
  if (i <= 0) throw new Error(`--extra needs host:box, got ${JSON.stringify(spec)}`);
  return { hostPath: spec.slice(0, i), boxPath: spec.slice(i + 1) };
}

/** `pnpm box` runs in packages/box, so a relative path would silently name the wrong place. */
export function requireAbsolute(path: string, what: string): string {
  if (!isAbsolute(path)) throw new Error(`${what} must be an absolute path: ${JSON.stringify(path)}`);
  return path;
}

const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const LAYOUT = /[\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** Replaces control characters (not newline or tab) with `?`; `layout` also replaces line separators and bidi marks. */
export function replaceControls(s: string, { layout = false }: { layout?: boolean } = {}): string {
  const plain = s.replace(CONTROLS, '?');
  return layout ? plain.replace(LAYOUT, '?') : plain;
}

/** Strips control characters (terminal escapes) from text that may come from the box. */
export function printable(s: string, max = 2000): string {
  return replaceControls(s).trim().slice(0, max);
}

async function mustGit(host: Shell, repo: string, what: string, args: readonly string[], opts?: ExecOptions): Promise<string> {
  const result = await git(host, repo, args, opts).catch((error: unknown) => {
    throw error instanceof OutputLimitError ? new Error(`${what}: output larger than ${sizeLabel(error.limit)}`) : error;
  });
  if (result.code !== 0) throw new Error(`${what} failed: ${printable(result.stderr)}`);
  return result.stdout.toString('utf8').trim();
}

async function mustBox(box: BoxExec, what: string, cmd: string, input?: Buffer): Promise<void> {
  const result = await box.run(cmd, input, { login: false });
  if (result.code !== 0) throw new Error(`${what} failed in the box (exit ${result.code}): ${printable(result.stderr)}`);
}

/** The path relative to the box's /work, which is the cwd of every box command. */
export function boxWorkPath(boxPath: string): string {
  const normalized = posix.normalize(boxPath);
  if (!posix.isAbsolute(boxPath) || !normalized.startsWith(`${BOX_WORK}/`) || normalized.split('/').includes('..')) {
    throw new Error(`extra box path must be under ${BOX_WORK}/: ${JSON.stringify(boxPath)}`);
  }
  const rel = normalized.slice(BOX_WORK.length + 1).replace(/\/+$/, '');
  if (rel === '') throw new Error(`extra box path must be under ${BOX_WORK}/: ${JSON.stringify(boxPath)}`);
  return rel;
}

function baseRefOf(name: string): string {
  return `refs/box-base/${name}`;
}

/** Removes temp dirs a killed run left behind. */
async function sweepStaleTemps(gitDir: string): Promise<void> {
  const cutoff = Date.now() - STALE_TEMP_MS;
  for (const entry of await readdir(gitDir)) {
    if (!entry.startsWith('box-')) continue;
    const path = join(gitDir, entry);
    const info = await lstat(path);
    if (info.isDirectory() && info.mtimeMs < cutoff) await rm(path, { recursive: true, force: true });
  }
}

/** A private (0700) temp dir inside the repo's git dir, removed afterwards. */
async function withGitTemp<T>(host: Shell, repo: string, use: (dir: string) => Promise<T>): Promise<T> {
  const gitDir = await mustGit(host, repo, 'git rev-parse', ['rev-parse', '--absolute-git-dir']);
  await sweepStaleTemps(gitDir);
  const dir = await mkdtemp(join(gitDir, 'box-'));
  try {
    return await use(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** dev:ino of a path and of each of its ancestors, compared by identity so no spelling slips past. */
async function identities(real: string): Promise<string[]> {
  const ids: string[] = [];
  for (let path = real; ; path = dirname(path)) {
    const info = await stat(path);
    ids.push(`${info.dev}:${info.ino}`);
    if (dirname(path) === path) return ids;
  }
}

/** Refuses a host path that is a link, or that is in or holds a secret folder. */
async function checkHostPath(hostPath: string, home: string): Promise<{ isDir: boolean }> {
  requireAbsolute(hostPath, 'extra host path');
  const info = await lstat(hostPath);
  if (info.isSymbolicLink()) throw new Error(`extra host path is a symlink; pass its target: ${hostPath}`);
  const hostIds = await identities(await realpath(hostPath));
  const hostId = hostIds[0]!;
  for (const secretPath of SECRET_PATHS.map((p) => join(home, p))) {
    const secretReal = await realpath(secretPath).catch(() => undefined);
    if (secretReal === undefined) continue;
    const secretIds = await identities(secretReal);
    // The host path is the secret or inside it, or the secret is inside the host path.
    if (hostIds.includes(secretIds[0]!) || secretIds.includes(hostId)) {
      throw new Error(`extra host path is, is in, or holds a secret path (${secretPath}): ${hostPath}`);
    }
  }
  return { isDir: info.isDirectory() };
}

export async function pushIn(
  host: Shell,
  box: BoxExec,
  repo: string,
  name: string,
  baseRef: string,
  extras: readonly Extra[],
  opts: { force?: boolean; home?: string; launch?: Launch } = {},
): Promise<void> {
  parseBoxName(name);
  requireAbsolute(repo, 'repo');
  const home = opts.home ?? homedir();
  const targets = [];
  for (const extra of extras) {
    const rel = boxWorkPath(extra.boxPath);
    targets.push({ rel, hostPath: extra.hostPath, ...(await checkHostPath(extra.hostPath, home)) });
  }
  const existing = await box.run('if [ -e .git ]; then echo repo; else echo none; fi', undefined, { login: false });
  const state = existing.stdout.toString('utf8').trim();
  if (existing.code !== 0 || (state !== 'repo' && state !== 'none')) {
    throw new Error(`checking for an existing repository failed in the box (exit ${existing.code}): ${printable(existing.stderr)}`);
  }
  if (state === 'repo' && !opts.force) throw new Error(`box ${name} already has a git repository in ${BOX_WORK}; pass --force to replace it`);

  const base = await mustGit(host, repo, 'resolving the base', ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`]);
  const recorded = baseRefOf(name);
  await mustGit(host, repo, 'recording the base', ['update-ref', recorded, base]);
  const bundle = await withGitTemp(host, repo, async (dir) => {
    const file = join(dir, 'base.bundle');
    await mustGit(host, repo, 'git bundle create', ['bundle', 'create', '--quiet', file, recorded]);
    return readFile(file);
  });

  const wipe = opts.force ? 'find . -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +\n' : '';
  await mustBox(
    box,
    'cloning the base',
    `set -euo pipefail
${wipe}b=$(mktemp); trap 'rm -f "$b"' EXIT; cat > "$b"
git init -q -b main .
git fetch -q --no-tags --update-head-ok "$b" ${shq(`${recorded}:refs/heads/main`)}
git reset -q --hard main
git config user.name agent
git config user.email agent@box.invalid`,
    bundle,
  );

  for (const target of targets) {
    const rel = shq(target.rel);
    if (target.isDir) {
      // GNU tar archives symlinks as symlinks unless told to dereference (-h).
      const tar = await exec(host, 'tar', ['-C', target.hostPath, '-cf', '-', '.'], { maxStdoutBytes: MAX_EXTRA_BYTES }).catch((error: unknown) => {
        throw error instanceof OutputLimitError ? new Error(`extra ${target.hostPath} is larger than ${sizeLabel(MAX_EXTRA_BYTES)}`) : error;
      });
      if (tar.code !== 0) throw new Error(`tar failed: ${printable(tar.stderr)}`);
      await mustBox(box, `copying ${target.hostPath}`, `set -euo pipefail; mkdir -p ${rel} && tar -C ${rel} -xf - --no-same-owner`, tar.stdout);
    } else {
      await mustBox(box, `copying ${target.hostPath}`, `set -euo pipefail; mkdir -p "$(dirname ${rel})" && cat > ${rel}`, await readFile(target.hostPath));
    }
  }
  if (opts.launch) await writeLaunch(box, opts.launch);
}

/**
 * Replaces the launch files of the control dir, writing `ready` last: the entrypoint starts claude
 * on it. The box channel lives in the same dir and is installed before the push: it stays.
 */
async function writeLaunch(box: BoxExec, launch: Launch): Promise<void> {
  const control = shq(BOX_CONTROL);
  const files = { 'brief.md': launch.brief, model: launch.model, name: launch.name, 'notes.md': launch.notes };
  const old = [...Object.keys(files), 'ready', 'started'].map((f) => shq(`${BOX_CONTROL}/${f}`)).join(' ');
  await mustBox(box, 'clearing the launch files', `mkdir -p ${control} && chmod 700 ${control} && rm -f ${old}`);
  for (const [file, text] of Object.entries(files)) {
    if (!text) continue;
    await mustBox(box, `writing ${file}`, `cat > ${shq(`${BOX_CONTROL}/${file}`)}`, Buffer.from(text, 'utf8'));
  }
  await mustBox(box, 'marking the box ready', `touch ${shq(`${BOX_CONTROL}/ready`)}`);
}

/** Checks the pack's trailing checksum: `git bundle verify` reads only the header. */
function verifyPackChecksum(bundle: Buffer): void {
  const end = bundle.indexOf('\n\n');
  if (end < 0) throw new Error('bundle verify failed: no header');
  const header = bundle.subarray(0, end).toString('utf8');
  const algo = /^@object-format=sha256$/m.test(header) ? 'sha256' : 'sha1';
  const hashLen = algo === 'sha256' ? 32 : 20;
  const pack = bundle.subarray(end + 2);
  if (pack.length < 12 + hashLen || pack.subarray(0, 4).toString('latin1') !== 'PACK') throw new Error('bundle verify failed: no pack');
  const digest = createHash(algo).update(pack.subarray(0, pack.length - hashLen)).digest();
  if (!digest.equals(pack.subarray(pack.length - hashLen))) throw new Error('bundle verify failed: pack checksum mismatch (truncated or corrupt)');
}

/** The oid of the bundle's one `HEAD`; the box's other ref names are never used. */
function bundleHead(listHeads: string): string {
  const heads = listHeads.split('\n').flatMap((line) => {
    const match = /^(\S+) HEAD$/.exec(line);
    return match ? [match[1]!] : [];
  });
  if (heads.length !== 1) throw new Error(heads.length === 0 ? 'the box bundle has no HEAD' : 'the box bundle has more than one HEAD');
  if (!OID.test(heads[0]!)) throw new Error('the box bundle has a malformed HEAD');
  return heads[0]!;
}

function sizeLabel(bytes: number): string {
  return bytes % MIB === 0 ? `${bytes / MIB} MB` : `${bytes} bytes`;
}

/**
 * Indexes the bundle's pack with strict fsck into a quarantine object dir, so a corrupt object is refused
 * whatever the git version (older git does not fsck a pack unbundled by fetch). Returns its env.
 */
async function quarantine(host: Shell, repo: string, dir: string, bundle: Buffer): Promise<Record<string, string>> {
  const objects = join(dir, 'objects');
  await mkdir(join(objects, 'pack'), { recursive: true });
  const hostObjects = await mustGit(host, repo, 'git rev-parse', ['rev-parse', '--path-format=absolute', '--git-path', 'objects']);
  const env = { GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: hostObjects };
  const pack = bundle.subarray(bundle.indexOf('\n\n') + 2);
  const indexed = await git(host, repo, ['index-pack', '--stdin', '--fix-thin', '--strict', '--fsck-objects'], { input: pack, env });
  if (indexed.code !== 0) throw new Error(`index-pack --strict refused the bundle: ${printable(indexed.stderr)}`);
  return env;
}

export async function forgetBase(host: Shell, repo: string, name: string): Promise<void> {
  requireAbsolute(repo, 'repo');
  await mustGit(host, repo, 'forgetting the base', ['update-ref', '-d', baseRefOf(parseBoxName(name))]);
}

export async function fetchOut(
  host: Shell,
  box: BoxExec,
  repo: string,
  name: string,
  opts: { maxBundleBytes?: number; force?: boolean } = {},
): Promise<FetchResult> {
  parseBoxName(name);
  requireAbsolute(repo, 'repo');
  const cap = opts.maxBundleBytes ?? MAX_BUNDLE_BYTES;
  const baseResult = await git(host, repo, ['rev-parse', '--verify', '--quiet', `${baseRefOf(name)}^{commit}`]);
  const base = baseResult.stdout.toString('utf8').trim();
  if (baseResult.code !== 0 || !OID.test(base)) throw new Error(`no base recorded for box ${name} in ${repo}; push it first`);

  const tooBig = new Error(`box ${name}: bundle larger than ${sizeLabel(cap)}`);
  const create = `if [ "$(git rev-parse HEAD)" = ${base} ]; then exit ${NO_NEW_COMMITS_EXIT}; fi\ngit bundle create - HEAD ^${base}`;
  const out = await box.run(create, undefined, { maxStdoutBytes: cap + 1, login: false }).catch((error: unknown) => {
    throw error instanceof OutputLimitError ? tooBig : error;
  });
  if (out.code === NO_NEW_COMMITS_EXIT) throw new NoNewCommitsError(name);
  if (out.code !== 0) throw new Error(`git bundle create failed in the box (exit ${out.code}): ${printable(out.stderr)}`);
  if (out.stdout.length > cap) throw tooBig;

  const ref = `refs/heads/box/${name}`;
  return withGitTemp(host, repo, async (dir) => {
    const file = join(dir, 'box.bundle');
    await writeFile(file, out.stdout, { mode: 0o600, flag: 'wx' });
    verifyPackChecksum(out.stdout);
    const verify = await git(host, repo, ['bundle', 'verify', '--quiet', file]);
    if (verify.code !== 0) throw new Error(`bundle verify failed: ${printable(verify.stderr)}`);
    const oid = bundleHead(await mustGit(host, repo, 'git bundle list-heads', ['bundle', 'list-heads', file, 'HEAD']));

    const env = await quarantine(host, repo, dir, out.stdout);
    if ((await mustGit(host, repo, 'git rev-list', ['rev-list', '--count', `${base}..${oid}`], { env })) === '0') {
      throw new NoNewCommitsError(name);
    }
    const current = await git(host, repo, ['rev-parse', '--verify', '--quiet', ref]);
    if (current.code === 0 && !opts.force) {
      const ancestor = await git(host, repo, ['merge-base', '--is-ancestor', current.stdout.toString('utf8').trim(), oid], { env });
      if (ancestor.code !== 0) throw new Error(`${ref} is not an ancestor of the box HEAD; pass --force to replace it`);
    }
    await mustGit(host, repo, 'git fetch', [
      'fetch',
      '--quiet',
      '--no-tags',
      '--no-prune',
      '--no-write-fetch-head',
      '--no-recurse-submodules',
      '--no-auto-maintenance',
      file,
      `${opts.force ? '+' : ''}${oid}:${ref}`,
    ]);
    const commits = Number(await mustGit(host, repo, 'git rev-list', ['rev-list', '--count', `${base}..${oid}`]));
    const diffstat = await mustGit(host, repo, 'git diff', ['diff', '--stat', `--stat-count=${DIFFSTAT_FILES}`, '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', `${base}..${oid}`]);
    return { ref, commits, diffstat };
  });
}
