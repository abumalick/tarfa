import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { shq, type BoxExec } from '../box/boxes';
import { parseBoxName } from '../box/name';

export const MAX_BUNDLE_BYTES = 500 * 1024 * 1024;
const BOX_WORK = '/work';
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// Every host git call runs with these: box data must never run a hook, a monitor or a transport.
const SAFE_CONFIG = [
  'core.hooksPath=/dev/null',
  'core.fsmonitor=false',
  'core.quotePath=true',
  'transfer.fsckObjects=true',
  'fetch.fsckObjects=true',
  'receive.fsckObjects=true',
  'protocol.allow=never',
  'protocol.file.allow=always',
  'gc.auto=0',
].flatMap((kv) => ['-c', kv]);

export interface Extra {
  hostPath: string;
  boxPath: string;
}

export interface FetchResult {
  ref: string;
  commits: number;
  diffstat: string;
}

interface Result {
  code: number;
  stdout: Buffer;
  stderr: string;
}

function hostEnv(): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  };
}

function exec(cmd: string, args: readonly string[]): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: hostEnv() });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 128, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8') }));
  });
}

function git(repo: string, args: readonly string[]): Promise<Result> {
  return exec('git', ['-C', repo, ...SAFE_CONFIG, ...args]);
}

/** Strips control characters (terminal escapes) from text that may come from the box. */
function printable(s: string): string {
  return s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '?').trim().slice(0, 2000);
}

async function mustGit(repo: string, what: string, args: readonly string[]): Promise<string> {
  const result = await git(repo, args);
  if (result.code !== 0) throw new Error(`${what} failed: ${printable(result.stderr)}`);
  return result.stdout.toString('utf8').trim();
}

async function mustBox(box: BoxExec, what: string, cmd: string, input?: Buffer): Promise<void> {
  const result = await box.run(cmd, input);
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

/** A private temp dir inside the repo's git dir, removed afterwards. */
async function withGitTemp<T>(repo: string, use: (dir: string) => Promise<T>): Promise<T> {
  const gitDir = await mustGit(repo, 'git rev-parse', ['rev-parse', '--absolute-git-dir']);
  const dir = await mkdtemp(join(gitDir, 'box-'));
  try {
    return await use(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function pushIn(
  box: BoxExec,
  repo: string,
  name: string,
  baseRef: string,
  extras: readonly Extra[],
  opts: { force?: boolean } = {},
): Promise<void> {
  parseBoxName(name);
  const targets = await Promise.all(
    extras.map(async (extra) => ({ rel: boxWorkPath(extra.boxPath), hostPath: extra.hostPath, isDir: (await stat(extra.hostPath)).isDirectory() })),
  );
  const existing = await box.run('test -e .git');
  if (existing.code === 0 && !opts.force) throw new Error(`box ${name} already has a git repository in ${BOX_WORK}; pass --force to replace it`);

  const base = await mustGit(repo, 'resolving the base', ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`]);
  const recorded = baseRefOf(name);
  await mustGit(repo, 'recording the base', ['update-ref', recorded, base]);
  const bundle = await withGitTemp(repo, async (dir) => {
    const file = join(dir, 'base.bundle');
    await mustGit(repo, 'git bundle create', ['bundle', 'create', '--quiet', file, recorded]);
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
git config user.email agent@box.invalid
printf '/.box/\\n' >> .git/info/exclude`,
    bundle,
  );

  for (const target of targets) {
    const rel = shq(target.rel);
    if (target.isDir) {
      // GNU tar archives symlinks as symlinks unless told to dereference (-h).
      const tar = await exec('tar', ['-C', target.hostPath, '-cf', '-', '.']);
      if (tar.code !== 0) throw new Error(`tar failed: ${tar.stderr.trim()}`);
      await mustBox(box, `copying ${target.hostPath}`, `set -euo pipefail; mkdir -p ${rel} && tar -C ${rel} -xf - --no-same-owner`, tar.stdout);
    } else {
      await mustBox(box, `copying ${target.hostPath}`, `set -euo pipefail; mkdir -p "$(dirname ${rel})" && cat > ${rel}`, await readFile(target.hostPath));
    }
  }
  await mustBox(box, 'marking the box ready', 'mkdir -p .box && touch .box/ready');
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

export async function fetchOut(box: BoxExec, repo: string, name: string, opts: { maxBundleBytes?: number } = {}): Promise<FetchResult> {
  parseBoxName(name);
  const cap = opts.maxBundleBytes ?? MAX_BUNDLE_BYTES;
  const baseResult = await git(repo, ['rev-parse', '--verify', '--quiet', `${baseRefOf(name)}^{commit}`]);
  const base = baseResult.stdout.toString('utf8').trim();
  if (baseResult.code !== 0 || !OID.test(base)) throw new Error(`no base recorded for box ${name} in ${repo}; push it first`);

  // BoxExec buffers the whole output, so the cap is checked once it has arrived.
  const out = await box.run(`git bundle create - HEAD ^${base}`);
  if (out.code !== 0) throw new Error(`git bundle create failed in the box (exit ${out.code}): ${printable(out.stderr)}`);
  if (out.stdout.length > cap) throw new Error(`the box bundle is ${out.stdout.length} bytes, over the ${cap}-byte limit`);

  const ref = `refs/heads/box/${name}`;
  return withGitTemp(repo, async (dir) => {
    const file = join(dir, 'box.bundle');
    await writeFile(file, out.stdout, { mode: 0o600, flag: 'wx' });
    verifyPackChecksum(out.stdout);
    const verify = await git(repo, ['bundle', 'verify', '--quiet', file]);
    if (verify.code !== 0) throw new Error(`bundle verify failed: ${printable(verify.stderr)}`);
    const oid = bundleHead(await mustGit(repo, 'git bundle list-heads', ['bundle', 'list-heads', file]));

    const known = await git(repo, ['cat-file', '-e', oid]);
    if (known.code === 0 && (await mustGit(repo, 'git rev-list', ['rev-list', '--count', `${base}..${oid}`])) === '0') {
      throw new Error(`no new commits in box ${name}`);
    }
    await mustGit(repo, 'git fetch', [
      'fetch',
      '--quiet',
      '--no-tags',
      '--no-prune',
      '--no-write-fetch-head',
      '--no-recurse-submodules',
      '--no-auto-maintenance',
      file,
      `+${oid}:${ref}`,
    ]);
    const commits = Number(await mustGit(repo, 'git rev-list', ['rev-list', '--count', `${base}..${oid}`]));
    const diffstat = await mustGit(repo, 'git diff', ['diff', '--stat', '--no-ext-diff', '--no-textconv', '--no-color', `${base}..${oid}`]);
    return { ref, commits, diffstat };
  });
}
