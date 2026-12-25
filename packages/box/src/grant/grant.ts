import { spawn as spawnChild } from 'node:child_process';
import { randomBytes } from 'node:crypto';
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
const MAX_OUTPUT_BYTES = 64 * MIB;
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

async function expiryOf(dir: string, box: string, grant: string): Promise<Date | undefined> {
  let text: string;
  try {
    text = await readFile(join(dir, parseBoxName(box), parseBoxName(grant)), 'utf8');
  } catch {
    return undefined;
  }
  const expires = new Date(text.trim());
  return Number.isNaN(expires.getTime()) ? undefined : expires;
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

export interface Spawned {
  write(stdin: Buffer): void;
  kill(): void;
  done: Promise<{ code: number; stdout: Buffer; stderr: Buffer }>;
}

export type SpawnFn = (cmd: string, args: string[], opts: { env: Record<string, string | undefined> }) => Spawned;

export interface GrantRequest {
  /** What the box's ssh was called with. */
  argv: string[];
  stdin: Buffer;
}

export interface GrantResult {
  code: number;
  stdout: Buffer;
  stderr: Buffer;
}

/** Refusals the box is told about: none of them ran anything. */
export class GrantRefused extends Error {}

function spawnSsh(cmd: string, args: string[], opts: { env: Record<string, string | undefined> }): Spawned {
  const child = spawnChild(cmd, args, { env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] });
  const take = (stream: NodeJS.ReadableStream) => {
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on('data', (c: Buffer) => {
      if (size >= MAX_OUTPUT_BYTES) return;
      chunks.push(c.subarray(0, MAX_OUTPUT_BYTES - size));
      size += c.length;
    });
    return () => Buffer.concat(chunks);
  };
  const stdout = take(child.stdout!);
  const stderr = take(child.stderr!);
  const done = new Promise<{ code: number; stdout: Buffer; stderr: Buffer }>((resolve) => {
    child.on('error', (error) => resolve({ code: 255, stdout: stdout(), stderr: Buffer.from(String(error)) }));
    child.on('close', (code, signal) => resolve({ code: code ?? (signal ? 137 : 255), stdout: stdout(), stderr: stderr() }));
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

export interface GrantRunnerOptions {
  /** The grants the role of `box` offers (none for a box without a role). */
  grantsOf: (box: string) => Record<string, RoleGrant>;
  grantsDir: string;
  /** `<logDir>/<box>.jsonl`: every run, its command and its stdin. */
  logDir: string;
  now: () => Date;
  spawn?: SpawnFn;
}

/**
 * Runs what a box's ssh asked, when the box holds a live grant for that target: the grant whose
 * `user@host` is a word of the argv, with only the words after it as the command (the box's own
 * options go nowhere), killed when the grant expires.
 */
export function grantRunner(opts: GrantRunnerOptions): (box: string, request: GrantRequest) => Promise<GrantResult> {
  const spawn = opts.spawn ?? spawnSsh;
  return async (box, request) => {
    const grants = Object.values(opts.grantsOf(box));
    let grant: RoleGrant | undefined;
    let at = -1;
    for (const g of grants) {
      const index = request.argv.findIndex((word) => word === `${g.user}@${g.host}`);
      if (index >= 0) {
        grant = g;
        at = index;
        break;
      }
    }
    if (!grant) throw new GrantRefused('no grant of this box reaches that ssh target');
    const now = opts.now();
    const expires = await expiryOf(opts.grantsDir, box, grant.name);
    if (expires === undefined || expires <= now) throw new GrantRefused(`grant ${grant.name} is not granted now: ask for it`);
    const command = commandAfter(request.argv.slice(at + 1));
    if (command[0] === undefined || !grant.verbs.includes(command[0])) throw new GrantRefused(`${JSON.stringify(command[0] ?? '')} is not a verb of grant ${grant.name}`);
    const odd = command.find((word) => !WORD.test(word));
    if (odd !== undefined) throw new GrantRefused(`command word ${JSON.stringify(odd)} is not plain`);

    const args = [
      '-F', '/dev/null', '-i', grant.key, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', `UserKnownHostsFile=${grant.knownHosts}`,
      '-o', 'StrictHostKeyChecking=yes', '-o', 'ClearAllForwardings=yes', '-p', String(grant.port), '-T', `${grant.user}@${grant.host}`, '--', ...command,
    ];
    const child = spawn('ssh', args, { env: { PATH: process.env.PATH } });
    const timer = setTimeout(() => child.kill(), expires.getTime() - now.getTime());
    child.write(request.stdin);
    const result = await child.done.finally(() => clearTimeout(timer));

    await mkdir(opts.logDir, { recursive: true, mode: 0o700 });
    const stdin = request.stdin.subarray(0, MAX_LOGGED_STDIN_BYTES).toString('utf8');
    const line = { time: now.toISOString(), box, grant: grant.name, command, stdin, stdinTruncated: request.stdin.length > MAX_LOGGED_STDIN_BYTES, code: result.code, stdoutBytes: result.stdout.length };
    await appendFile(join(opts.logDir, `${parseBoxName(box)}.jsonl`), `${JSON.stringify(line)}\n`, { mode: 0o600 });
    return result;
  };
}
