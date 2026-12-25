import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { forgetGrants, grantRunner, liveGrants, parseGrants, revokeGrant, saveGrant, type Spawned } from './grant';

let root: string;
let roleDir: string;
let grantsDir: string;
let logDir: string;

const GRANT = { label: 'Read the production database', ssh: 'reader@db.example.com', key: 'reader-key', knownHosts: 'known_hosts', verbs: ['sql', 'tables'], maxMinutes: 60 };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'box-grant-'));
  roleDir = join(root, 'roles', 'web-dev');
  grantsDir = join(root, 'state', 'grants');
  logDir = join(root, 'state', 'grant-log');
  await mkdir(roleDir, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('parseGrants', () => {
  it('reads each grant, its files resolved inside the role dir', () => {
    expect(parseGrants({ 'prod-read': GRANT }, roleDir, 'role.json')).toEqual({
      'prod-read': { name: 'prod-read', label: GRANT.label, user: 'reader', host: 'db.example.com', port: 22, key: join(roleDir, 'reader-key'), knownHosts: join(roleDir, 'known_hosts'), verbs: ['sql', 'tables'], maxMinutes: 60 },
    });
    expect(parseGrants(undefined, roleDir, 'role.json')).toEqual({});
    expect(parseGrants({ g: { ...GRANT, ssh: 'reader@10.1.2.3:2222' } }, roleDir, 'role.json').g).toMatchObject({ host: '10.1.2.3', port: 2222 });
  });

  it.each([
    [{ ...GRANT, ssh: 'db.example.com' }, 'ssh'],
    [{ ...GRANT, ssh: '-oProxyCommand=x@h' }, 'ssh'],
    [{ ...GRANT, ssh: 'reader@-h' }, 'ssh'],
    [{ ...GRANT, key: '../x' }, 'key'],
    [{ ...GRANT, key: '/etc/ssh/key' }, 'key'],
    [{ ...GRANT, knownHosts: undefined }, 'knownHosts'],
    [{ ...GRANT, verbs: [] }, 'verbs'],
    [{ ...GRANT, verbs: ['sql; rm'] }, 'verbs'],
    [{ ...GRANT, maxMinutes: 0 }, 'maxMinutes'],
    [{ ...GRANT, maxMinutes: 1441 }, 'maxMinutes'],
    [{ ...GRANT, label: '' }, 'label'],
    [{ ...GRANT, label: 'x\u001b[2J' }, 'label'],
  ])('refuses %j', (grant, field) => {
    expect(() => parseGrants({ g: grant }, roleDir, 'role.json')).toThrow(field);
  });

  it('refuses a grant name no box could carry', () => {
    expect(() => parseGrants({ '../x': GRANT }, roleDir, 'role.json')).toThrow('grant name');
  });
});

describe('live grants', () => {
  it('keeps a grant until it expires, private to the user, and forgets a box with all its grants', async () => {
    const now = new Date('2026-12-25T10:00:00Z');
    await saveGrant(grantsDir, 'feat-1', 'prod-read', new Date('2026-12-25T10:30:00Z'));
    expect((await stat(join(grantsDir, 'feat-1', 'prod-read'))).mode & 0o777).toBe(0o600);
    expect((await stat(join(grantsDir, 'feat-1'))).mode & 0o777).toBe(0o700);
    expect(await liveGrants(grantsDir, 'feat-1', now)).toEqual([{ name: 'prod-read', expires: new Date('2026-12-25T10:30:00Z') }]);
    expect(await liveGrants(grantsDir, 'feat-1', new Date('2026-12-25T10:30:00Z'))).toEqual([]);
    expect(await liveGrants(grantsDir, 'feat-2', now)).toEqual([]);
    await forgetGrants(grantsDir, 'feat-1');
    expect(await liveGrants(grantsDir, 'feat-1', now)).toEqual([]);
  });

  it('revokes one grant, and takes an unreadable grant file as no grant', async () => {
    const now = new Date('2026-12-25T10:00:00Z');
    await saveGrant(grantsDir, 'feat-1', 'prod-read', new Date('2026-12-25T11:00:00Z'));
    await revokeGrant(grantsDir, 'feat-1', 'prod-read');
    expect(await liveGrants(grantsDir, 'feat-1', now)).toEqual([]);
    await mkdir(join(grantsDir, 'feat-1'), { recursive: true });
    await writeFile(join(grantsDir, 'feat-1', 'broken'), 'not a date');
    expect(await liveGrants(grantsDir, 'feat-1', now)).toEqual([]);
  });
});

describe('grantRunner', () => {
  const grants = () => parseGrants({ 'prod-read': GRANT }, roleDir, 'role.json');
  let spawned: { cmd: string; args: string[]; stdin: string; env: Record<string, string | undefined> }[];
  let now: Date;
  let killed: number;

  const fakeSpawn = (reply: { code: number; stdout?: string; stderr?: string; hang?: boolean } = { code: 0, stdout: 'rows\n' }) =>
    (cmd: string, args: string[], opts: { env: Record<string, string | undefined> }): Spawned => {
      const call = { cmd, args, stdin: '', env: opts.env };
      spawned.push(call);
      let finish!: (r: { code: number; stdout: Buffer; stderr: Buffer }) => void;
      const done = new Promise<{ code: number; stdout: Buffer; stderr: Buffer }>((r) => (finish = r));
      return {
        write: (data: Buffer) => {
          call.stdin = data.toString();
          if (!reply.hang) finish({ code: reply.code, stdout: Buffer.from(reply.stdout ?? ''), stderr: Buffer.from(reply.stderr ?? '') });
        },
        kill: () => {
          killed++;
          finish({ code: 137, stdout: Buffer.alloc(0), stderr: Buffer.from('killed') });
        },
        done,
      };
    };

  const runner = (spawn = fakeSpawn()) =>
    grantRunner({ grantsOf: (box) => (box === 'feat-1' ? grants() : {}), grantsDir, logDir, now: () => now, spawn });

  beforeEach(async () => {
    spawned = [];
    killed = 0;
    now = new Date('2026-12-25T10:00:00Z');
    await saveGrant(grantsDir, 'feat-1', 'prod-read', new Date('2026-12-25T10:30:00Z'));
  });

  it("runs ssh with the role's key and known hosts on the grant's target, only the command words the box gave after it", async () => {
    const result = await runner()('feat-1', { argv: ['-i', '/home/agent/.ssh/id', '-o', 'ProxyCommand=evil', 'reader@db.example.com', 'sql', '--json'], stdin: Buffer.from('select 1') });
    expect(result).toEqual({ code: 0, stdout: Buffer.from('rows\n'), stderr: Buffer.alloc(0) });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.cmd).toBe('ssh');
    expect(spawned[0]!.args).toEqual([
      '-F', '/dev/null', '-i', join(roleDir, 'reader-key'), '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', `UserKnownHostsFile=${join(roleDir, 'known_hosts')}`,
      '-o', 'StrictHostKeyChecking=yes', '-o', 'ClearAllForwardings=yes', '-p', '22', '-T', 'reader@db.example.com', '--', 'sql', '--json',
    ]);
    expect(spawned[0]!.stdin).toBe('select 1');
    expect(Object.keys(spawned[0]!.env).sort()).toEqual(['PATH']);
  });

  it.each([
    [['reader@db.example.com', '-p', '2222', '-o', 'X=y', '-T', 'sql', '--json'], ['sql', '--json']],
    [['reader@db.example.com', '-tt', '--', 'sql'], ['sql']],
    [['-p22', 'reader@db.example.com', '-oX=y', 'sql'], ['sql']],
  ])('drops the box options after the target too: %j', async (argv, command) => {
    await runner()('feat-1', { argv, stdin: Buffer.alloc(0) });
    expect(spawned[0]!.args.slice(spawned[0]!.args.indexOf('--') + 1)).toEqual(command);
  });

  it('logs each run with its box, grant, command and stdin, private to the user', async () => {
    await runner()('feat-1', { argv: ['reader@db.example.com', 'sql'], stdin: Buffer.from('select secret from t') });
    const file = join(logDir, 'feat-1.jsonl');
    const line = JSON.parse((await readFile(file, 'utf8')).trim());
    expect(line).toMatchObject({ time: '2026-12-25T10:00:00.000Z', box: 'feat-1', grant: 'prod-read', command: ['sql'], stdin: 'select secret from t', code: 0 });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it.each([
    [['reader@db.example.com', 'drop'], 'not a verb of grant prod-read'],
    [['reader@db.example.com'], 'not a verb of grant prod-read'],
    [['other@db.example.com', 'sql'], 'no grant of this box reaches'],
    [['db.example.com', 'sql'], 'no grant of this box reaches'],
  ])('refuses %j without running anything', async (argv, error) => {
    await expect(runner()('feat-1', { argv, stdin: Buffer.alloc(0) })).rejects.toThrow(error);
    expect(spawned).toEqual([]);
  });

  it('refuses a grant that was never given, has expired or was revoked, and a box without it', async () => {
    const run = runner();
    await expect(run('feat-2', { argv: ['reader@db.example.com', 'sql'], stdin: Buffer.alloc(0) })).rejects.toThrow('no grant of this box reaches');
    now = new Date('2026-12-25T10:30:00Z');
    await expect(run('feat-1', { argv: ['reader@db.example.com', 'sql'], stdin: Buffer.alloc(0) })).rejects.toThrow('not granted now');
    now = new Date('2026-12-25T10:00:00Z');
    await revokeGrant(grantsDir, 'feat-1', 'prod-read');
    await expect(run('feat-1', { argv: ['reader@db.example.com', 'sql'], stdin: Buffer.alloc(0) })).rejects.toThrow('not granted now');
    expect(spawned).toEqual([]);
  });

  it('stops a run when its grant expires', async () => {
    now = new Date('2026-12-25T10:29:59.950Z');
    const result = await runner(fakeSpawn({ code: 0, hang: true }))('feat-1', { argv: ['reader@db.example.com', 'sql'], stdin: Buffer.from('select pg_sleep(600)') });
    expect(killed).toBe(1);
    expect(result.code).toBe(137);
  });

  it('refuses a command word that is not plain', async () => {
    await expect(runner()('feat-1', { argv: ['reader@db.example.com', 'sql', '$(id)'], stdin: Buffer.alloc(0) })).rejects.toThrow('command word');
    expect(spawned).toEqual([]);
  });
});
