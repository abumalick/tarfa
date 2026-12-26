import { spawn as spawnChild } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { appendFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, normalize, sep } from 'node:path';
import { BOX_NAME_RE, parseBoxName } from '../box/name';
import { isRecord, MIB } from '../shared';

/**
 * A per-task grant a role offers: an SSH command service on the host's side, run by the egress
 * proxy on the box's behalf with the role's key, only while a live grant names the box.
 */
export interface RoleGrant {
  name: string;
  /** Written by the operator: what the phone shows when the grant is asked for. */
  label: string;
  user: string;
  host: string;
  port: number;
  /** The private key, in the role dir: it never enters a box. */
  key: string;
  knownHosts: string;
  /** The first command word a run may send. */
  verbs: string[];
  maxMinutes: number;
}

const SSH_USER = /^[a-z_][a-z0-9_-]{0,31}$/;
const SSH_HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
// Joined with spaces into the remote command line, after `--`: nothing a shell would read.
const WORD = /^[A-Za-z0-9_-][A-Za-z0-9_.,:=@/+-]*$/;
const VERB = /^[a-z][a-z0-9_-]*$/;
const PRINTABLE_LABEL = /^[\x20-\x7e]{1,80}$/;
const MAX_OUTPUT_BYTES = 16 * MIB;
// OpenSSH's options that take an argument (ssh(1)); it reads options after the destination too.
const SSH_OPTION_WITH_ARG = /^-[46AaCfGgKkMNnqsTtVvXxYy]*[BbcDEeFIiJLlmOoPpQRSWw]$/;
const MAX_LOGGED_STDIN_BYTES = MIB;

function roleFile(dir: string, file: unknown, field: string, path: string): string {
  if (typeof file !== 'string' || file === '' || isAbsolute(file) || normalize(file).split(sep).includes('..')) {
    throw new Error(`${path}: ${field} must name a file inside the role dir: ${JSON.stringify(file)}`);
  }
  return join(dir, file);
}

/** The `grants` of a role.json, at `path`, whose files sit in `dir`. */
export function parseGrants(json: unknown, dir: string, path: string): Record<string, RoleGrant> {
  if (json === undefined) return {};
  if (!isRecord(json)) throw new Error(`${path}: grants must be an object`);
  const grants: Record<string, RoleGrant> = {};
  for (const [name, raw] of Object.entries(json)) {
    const where = `${path}: grant ${JSON.stringify(name)}`;
    if (!BOX_NAME_RE.test(name)) throw new Error(`${path}: invalid grant name: ${JSON.stringify(name)}`);
    if (!isRecord(raw)) throw new Error(`${where}: not an object`);
    const { label, ssh, verbs, maxMinutes } = raw;
    if (typeof label !== 'string' || !PRINTABLE_LABEL.test(label)) throw new Error(`${where}: label must be 1 to 80 printable characters`);
    const target = typeof ssh === 'string' ? /^([^@]+)@([^@:]+)(?::(\d{1,5}))?$/.exec(ssh) : null;
    if (!target || !SSH_USER.test(target[1]!) || !SSH_HOST.test(target[2]!)) throw new Error(`${where}: ssh must be user@host or user@host:port: ${JSON.stringify(ssh)}`);
    const port = target[3] === undefined ? 22 : Number(target[3]);
    if (port < 1 || port > 65535) throw new Error(`${where}: ssh port out of range`);
    if (!Array.isArray(verbs) || verbs.length === 0 || !verbs.every((v) => typeof v === 'string' && VERB.test(v))) throw new Error(`${where}: verbs must be a list of plain words`);
    if (typeof maxMinutes !== 'number' || !Number.isInteger(maxMinutes) || maxMinutes < 1 || maxMinutes > 1440) throw new Error(`${where}: maxMinutes must be a whole number from 1 to 1440`);
    grants[name] = {
      name,
      label,
      user: target[1]!,
      host: target[2]!,
      port,
      key: roleFile(dir, raw.key, 'key', where),
      knownHosts: roleFile(dir, raw.knownHosts, 'knownHosts', where),
      verbs: verbs as string[],
      maxMinutes,
    };
  }
  return grants;
}

/** `<dir>/<box>/<grant>` holds its expiry; written by the host only, removed with the box. */
export async function saveGrant(dir: string, box: string, grant: string, expires: Date): Promise<void> {
  const boxDir = join(dir, parseBoxName(box));
  await mkdir(boxDir, { recursive: true, mode: 0o700 });
  const file = join(boxDir, parseBoxName(grant));
  const part = `${file}.${randomBytes(4).toString('hex')}.part`;
  await writeFile(part, expires.toISOString(), { mode: 0o600, flag: 'wx' });
  await rename(part, file);
}

export async function revokeGrant(dir: string, box: string, grant: string): Promise<void> {
  await rm(join(dir, parseBoxName(box), parseBoxName(grant)), { force: true });
}

export async function forgetGrants(dir: string, box: string): Promise<void> {
  await rm(join(dir, parseBoxName(box)), { recursive: true, force: true });
}

function parseExpiry(text: string): Date | undefined {
  const expires = new Date(text.trim());
  return Number.isNaN(expires.getTime()) ? undefined : expires;
}

async function expiryOf(dir: string, box: string, grant: string): Promise<Date | undefined> {
  let text: string;
  try {
    text = await readFile(join(dir, parseBoxName(box), parseBoxName(grant)), 'utf8');
  } catch {
    return undefined;
  }
  return parseExpiry(text);
}

/** When the grant of `box` ends, live or not; undefined when it was never given or was revoked. */
export function grantExpiry(dir: string, box: string, grant: string): Date | undefined {
  let text: string;
  try {
    text = readFileSync(join(dir, parseBoxName(box), parseBoxName(grant)), 'utf8');
  } catch {
    return undefined;
  }
  return parseExpiry(text);
}

/** The grants of `box` live at `now`. */
export async function liveGrants(dir: string, box: string, now: Date): Promise<{ name: string; expires: Date }[]> {
  let names: string[];
  try {
    names = await readdir(join(dir, parseBoxName(box)));
  } catch {
    return [];
  }
  const live: { name: string; expires: Date }[] = [];
  for (const name of names.filter((n) => BOX_NAME_RE.test(n)).sort()) {
    const expires = await expiryOf(dir, box, name);
    if (expires !== undefined && expires > now) live.push({ name, expires });
  }
  return live;
}

export interface SpawnResult {
  code: number;
  stdout: Buffer;
  stderr: Buffer;
  /** Output past the cap was dropped. */
  truncated?: boolean;
}

export interface Spawned {
  write(stdin: Buffer): void;
  kill(): void;
  done: Promise<SpawnResult>;
}

export type SpawnFn = (cmd: string, args: string[], opts: { env: Record<string, string | undefined> }) => Spawned;

export interface GrantRequest {
  /** What the box's ssh was called with. */
  argv: string[];
  stdin: Buffer;
  /** Aborted when the box hangs up: the run is killed. */
  signal?: AbortSignal;
}

export interface GrantResult {
  code: number;
  stdout: Buffer;
  stderr: Buffer;
  truncated: boolean;
}

/** Refusals the box is told about: none of them ran anything, and none names a host path. */
export class GrantRefused extends Error {}

function spawnSsh(cmd: string, args: string[], opts: { env: Record<string, string | undefined> }): Spawned {
  const child = spawnChild(cmd, args, { env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let truncated = false;
  const take = (stream: NodeJS.ReadableStream) => {
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on('data', (c: Buffer) => {
      if (size + c.length > MAX_OUTPUT_BYTES) truncated = true;
      if (size >= MAX_OUTPUT_BYTES) return;
      chunks.push(c.subarray(0, MAX_OUTPUT_BYTES - size));
      size += c.length;
    });
    return () => Buffer.concat(chunks);
  };
  const stdout = take(child.stdout!);
  const stderr = take(child.stderr!);
  const done = new Promise<SpawnResult>((resolve) => {
    child.on('error', (error) => resolve({ code: 255, stdout: stdout(), stderr: Buffer.from(String(error)), truncated }));
    child.on('close', (code, signal) => resolve({ code: code ?? (signal ? 137 : 255), stdout: stdout(), stderr: stderr(), truncated }));
  });
  child.stdin!.on('error', () => undefined);
  return { write: (data) => child.stdin!.end(data), kill: () => child.kill('SIGKILL'), done };
}

/** The remote command in what follows the destination: the box's options there are dropped too. */
function commandAfter(words: string[]): string[] {
  let i = 0;
  while (i < words.length && words[i]!.startsWith('-')) {
    if (words[i] === '--') return words.slice(i + 1);
    i += SSH_OPTION_WITH_ARG.test(words[i]!) ? 2 : 1;
  }
  return words.slice(i);
}

/** One run at a time per box, and a few in all: each holds an SSH session and its output in memory. */
const MAX_RUNS_PER_BOX = 1;
const MAX_RUNS = 4;

export interface GrantRunnerOptions {
  /** The grants the role of `box` offers (none for a box without a role). */
  grantsOf: (box: string) => Record<string, RoleGrant>;
  grantsDir: string;
  /** `<logDir>/<box>.jsonl`: a line as each run starts, its command and stdin, and one when it ends. */
  logDir: string;
  now: () => Date;
  spawn?: SpawnFn;
  /** How often a running grant is looked at again, so a revoke stops it. */
  checkEveryMs?: number;
}

/**
 * Runs what a box's ssh asked, when the box holds a live grant for that target: of the grants whose
 * `user@host` is a word of the argv, the live one whose verbs take the command (the words after the
 * target; the box's own options go nowhere). Killed when the grant expires or is revoked, or when
 * the box hangs up.
 */
export function grantRunner(opts: GrantRunnerOptions): (box: string, request: GrantRequest) => Promise<GrantResult> {
  const spawn = opts.spawn ?? spawnSsh;
  const running = new Map<string, number>();
  let total = 0;
  const log = async (box: string, line: Record<string, unknown>) => {
    await mkdir(opts.logDir, { recursive: true, mode: 0o700 });
    await appendFile(join(opts.logDir, `${parseBoxName(box)}.jsonl`), `${JSON.stringify(line)}\n`, { mode: 0o600 });
  };

  return async (box, request) => {
    const targeted = Object.values(opts.grantsOf(box)).flatMap((grant) => {
      const at = request.argv.indexOf(`${grant.user}@${grant.host}`);
      return at < 0 ? [] : [{ grant, command: commandAfter(request.argv.slice(at + 1)) }];
    });
    if (targeted.length === 0) throw new GrantRefused('no grant of this box reaches that ssh target');
    const now = opts.now();
    const live: ((typeof targeted)[number] & { expires: Date })[] = [];
    for (const t of targeted) {
      const expires = await expiryOf(opts.grantsDir, box, t.grant.name);
      if (expires !== undefined && expires > now) live.push({ ...t, expires });
    }
    const names = (list: { grant: RoleGrant }[]) => list.map((t) => t.grant.name).join(', ');
    if (live.length === 0) throw new GrantRefused(`grant ${names(targeted)} is not granted now: ask for it`);
    const fits = live.filter((t) => t.command[0] !== undefined && t.grant.verbs.includes(t.command[0]));
    if (fits.length === 0) throw new GrantRefused(`${JSON.stringify(live[0]!.command[0] ?? '')} is not a verb of grant ${names(live)}`);
    if (fits.length > 1) throw new GrantRefused(`grants ${names(fits)} both take this command: the role must tell them apart`);
    const { grant, command, expires } = fits[0]!;
    const odd = command.find((word) => !WORD.test(word));
    if (odd !== undefined) throw new GrantRefused(`command word ${JSON.stringify(odd)} is not plain`);
    if ((running.get(box) ?? 0) >= MAX_RUNS_PER_BOX) throw new GrantRefused('a run of this box is still going: wait for it');
    if (total >= MAX_RUNS) throw new GrantRefused('the host is running as many grants as it takes: try again shortly');

    // Logged before it runs: a run that never finishes, or a proxy that dies under it, is still on record.
    const stdin = request.stdin.subarray(0, MAX_LOGGED_STDIN_BYTES).toString('utf8');
    await log(box, { event: 'start', time: now.toISOString(), box, grant: grant.name, command, stdin, stdinTruncated: request.stdin.length > MAX_LOGGED_STDIN_BYTES });

    running.set(box, (running.get(box) ?? 0) + 1);
    total++;
    let stopped: string | undefined;
    try {
      const args = [
        '-F', '/dev/null', '-i', grant.key, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', `UserKnownHostsFile=${grant.knownHosts}`,
        '-o', 'StrictHostKeyChecking=yes', '-o', 'ClearAllForwardings=yes', '-p', String(grant.port), '-T', `${grant.user}@${grant.host}`, '--', ...command,
      ];
      const child = spawn('ssh', args, { env: { PATH: process.env.PATH } });
      const stop = (why: string) => {
        if (stopped !== undefined) return;
        stopped = why;
        child.kill();
      };
      const timer = setTimeout(() => stop('expired'), expires.getTime() - now.getTime());
      const check = setInterval(() => {
        void expiryOf(opts.grantsDir, box, grant.name).then((e) => {
          if (e === undefined || e <= opts.now()) stop('revoked');
        });
      }, opts.checkEveryMs ?? 2000);
      const hangUp = () => stop('hung up');
      if (request.signal?.aborted) hangUp();
      request.signal?.addEventListener('abort', hangUp);
      child.write(request.stdin);
      const result = await child.done.finally(() => {
        clearTimeout(timer);
        clearInterval(check);
        request.signal?.removeEventListener('abort', hangUp);
      });
      const truncated = result.truncated === true;
      await log(box, { event: 'done', time: opts.now().toISOString(), box, grant: grant.name, code: result.code, stdoutBytes: result.stdout.length, stderrBytes: result.stderr.length, truncated, ...(stopped ? { stopped } : {}) });
      return { code: result.code, stdout: result.stdout, stderr: result.stderr, truncated };
    } finally {
      running.set(box, running.get(box)! - 1);
      total--;
    }
  };
}
