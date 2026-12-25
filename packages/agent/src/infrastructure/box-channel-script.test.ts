import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { createServer, type Server } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOX_CHANNEL_SCRIPT } from './box-channel-script';
import { BOX_HOOK_FIELDS, BOX_SEND_WAIT_MS } from '../application/box-channel-rules';
import { SEND_TIMEOUT_MS } from '../application/box-channels';
import { HOOK_EVENTS } from '../application/install-hooks';
import { attentionDecision } from '../application/attention-decision';

// Under the repo's gitignored .tmp: a unix socket path must stay short, and tests keep out of /tmp.
const TMP_ROOT = fileURLToPath(new URL('../../../../.tmp', import.meta.url));

let home: string;
let script: string;
const children: ChildProcess[] = [];
const servers: Server[] = [];

beforeEach(() => {
  mkdirSync(TMP_ROOT, { recursive: true });
  home = mkdtempSync(join(TMP_ROOT, 'chan-'));
  mkdirSync(join(home, '.tarfa-box'), { mode: 0o700 });
  script = join(home, '.tarfa-box', 'channel.cjs');
  writeFileSync(script, BOX_CHANNEL_SCRIPT);
});

afterEach(() => {
  for (const c of children.splice(0)) c.kill('SIGKILL');
  for (const tail of tailsOf(home)) process.kill(tail, 'SIGKILL');
  for (const s of servers.splice(0)) s.close();
  rmSync(home, { recursive: true, force: true });
});

function start(args: string[], extraEnv: Record<string, string> = {}): ChildProcess {
  const child = spawn(process.execPath, [script, ...args], {
    env: { PATH: process.env.PATH, HOME: home, ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(child);
  return child;
}

function finish(child: ChildProcess): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (d) => (stdout += d));
    child.stderr!.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function run(args: string[], input = '', extraEnv: Record<string, string> = {}) {
  const child = start(args, extraEnv);
  child.stdin!.end(input);
  return finish(child);
}

function staleAndFreshReplies() {
  const replies = join(home, '.tarfa-box', 'replies');
  mkdirSync(replies, { recursive: true });
  const old = join(replies, '0000000000000001.json');
  const fresh = join(replies, '0000000000000002.json');
  writeFileSync(old, '{"result":"delivered"}');
  writeFileSync(fresh, '{"result":"delivered"}');
  const elevenMinutesAgo = (Date.now() - 11 * 60_000) / 1000;
  utimesSync(old, elevenMinutesAgo, elevenMinutesAgo);
  return { old, fresh };
}

const eventsFile = () => join(home, '.tarfa-box', 'events.jsonl');
const eventLines = () =>
  readFileSync(eventsFile(), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | undefined | false, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await sleep(25);
  }
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function tailsOf(homeDir: string): number[] {
  if (process.platform !== 'linux') return [];
  const out: number[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const args = readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').filter(Boolean);
      if (args[0]?.endsWith('tail') && args[args.length - 1] === join(homeDir, '.tarfa-box', 'events.jsonl')) out.push(Number(name));
    } catch {
      // gone
    }
  }
  return out;
}

describe('install', () => {
  const installAndRead = async () => {
    const res = await run(['install'], BOX_CHANNEL_SCRIPT);
    expect(res.code).toBe(0);
    return readFileSync(join(home, '.claude', 'settings.json'), 'utf8');
  };

  it('writes the shim, the script and the settings, and is idempotent', async () => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ skipDangerousModePermissionPrompt: true }));
    const first = await installAndRead();
    const second = await installAndRead();
    expect(second).toBe(first);

    const settings = JSON.parse(first);
    expect(settings.skipDangerousModePermissionPrompt).toBe(true);
    expect(settings.crossSessionInbound).toBe('accept');
    for (const event of HOOK_EVENTS) {
      expect(settings.hooks[event]).toEqual([
        { hooks: [{ type: 'command', command: `node "$HOME/.tarfa-box/channel.cjs" hook ${event}` }] },
      ]);
    }
    expect(readFileSync(script, 'utf8')).toBe(BOX_CHANNEL_SCRIPT);
    expect(statSync(join(home, '.tarfa-box')).mode & 0o777).toBe(0o700);
    const shim = join(home, '.local', 'bin', 'tarfa');
    expect(readFileSync(shim, 'utf8')).toBe('#!/bin/sh\nexec node "$HOME/.tarfa-box/channel.cjs" "$@"\n');
    expect(statSync(shim).mode & 0o777).toBe(0o755);
  });

  it('keeps a hook the box added itself', async () => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    const own = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] };
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [own], Elicit: [own] } }));
    const settings = JSON.parse(await installAndRead());
    expect(settings.hooks.PreToolUse).toHaveLength(2);
    expect(settings.hooks.PreToolUse).toContainEqual(own);
    expect(settings.hooks.Elicit).toEqual([own]);
    const again = JSON.parse(await installAndRead());
    expect(again.hooks.PreToolUse).toHaveLength(2);
  });

  it('refuses to overwrite a settings file it cannot parse', async () => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), '{ nope');
    const res = await run(['install'], BOX_CHANNEL_SCRIPT);
    expect(res.code).toBe(1);
    expect(readFileSync(join(home, '.claude', 'settings.json'), 'utf8')).toBe('{ nope');
    // On stderr, which the host quotes in its error.
    expect(res.stdout).toBe('');
    expect(res.stderr).toMatch(/^refused: .*settings\.json is not valid JSON\n$/);
  });

  it('sweeps replies older than 10 minutes and keeps fresh ones', async () => {
    const { old, fresh } = staleAndFreshReplies();
    expect((await run(['install'], BOX_CHANNEL_SCRIPT)).code).toBe(0);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });
});

describe('hook', () => {
  it('prunes a hook payload to the fields the host reads', async () => {
    const payload = {
      session_id: 's',
      transcript_path: '/x',
      cwd: '/y',
      tool_name: 'Bash',
      tool_input: { command: 'x'.repeat(1_000_000) },
    };
    const res = await run(['hook', 'PreToolUse'], JSON.stringify(payload));
    expect(res.code).toBe(0);
    const raw = readFileSync(eventsFile(), 'utf8');
    expect(raw.length).toBeLessThan(1024);
    expect(JSON.parse(raw)).toEqual({ k: 'hook', event: 'PreToolUse', claude: { tool_name: 'Bash' } });
  });

  it('cuts the last message to 64 000 characters and keeps the line under 64 KiB', async () => {
    const res = await run(['hook', 'Stop'], JSON.stringify({ last_assistant_message: 'é'.repeat(100_000) }));
    expect(res.code).toBe(0);
    const raw = readFileSync(eventsFile(), 'utf8');
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(65_536);
    expect(raw.endsWith('\n')).toBe(true);
    expect(eventLines()[0].claude.last_assistant_message.length).toBeGreaterThan(20_000);
  });

  it('drops the growing fields, not the event, when the line is still too long', async () => {
    const payload = {
      tool_name: 'Bash',
      error: { detail: 'e'.repeat(200_000) },
      background_tasks: Array.from({ length: 2000 }, (_, i) => ({ id: `b${i}`, type: 'shell', status: 'running', command: 'c'.repeat(150) })),
    };
    expect((await run(['hook', 'Stop'], JSON.stringify(payload))).code).toBe(0);
    const raw = readFileSync(eventsFile(), 'utf8');
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(65_536);
    expect(raw.split('\n').filter(Boolean)).toHaveLength(1);
    expect(eventLines()[0]).toEqual({ k: 'hook', event: 'Stop', claude: { tool_name: 'Bash' } });
  });

  it('exits 0 and writes nothing for garbage or an unknown event', async () => {
    expect((await run(['hook', 'Stop'], 'not json')).code).toBe(0);
    expect((await run(['hook', 'Elicit'], '{}')).code).toBe(0);
    expect(() => readFileSync(eventsFile())).toThrow();
  });
});

describe('grant', () => {
  const firstLine = () =>
    until(() => {
      try {
        return eventLines()[0];
      } catch {
        return undefined;
      }
    });

  it('asks the host and prints its answer', async () => {
    mkdirSync(join(home, '.tarfa-box', 'replies'));
    const done = finish(start(['grant', 'prod-read', '--minutes', '15', '--', 'check', 'one', 'row']));
    const line = await firstLine();
    expect(line).toMatchObject({ k: 'grant', grant: 'prod-read', minutes: 15, reason: 'check one row' });
    writeFileSync(join(home, '.tarfa-box', 'replies', `${line.id}.json`), '{"result":"asked","message":"the phone was asked"}');
    const res = await done;
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe('the phone was asked');
  });

  it('prints the reason when the host refuses', async () => {
    mkdirSync(join(home, '.tarfa-box', 'replies'));
    const done = finish(start(['grant', 'prod-read', '--', 'why']));
    const line = await firstLine();
    expect(line).not.toHaveProperty('minutes');
    writeFileSync(join(home, '.tarfa-box', 'replies', `${line.id}.json`), '{"result":"refused","reason":"no such grant"}');
    expect(await done).toMatchObject({ code: 1, stdout: 'refused: no such grant\n' });
  });

  it.each([
    [['grant', 'prod-read'], 'say why'],
    [['grant', '../x', '--', 'why'], 'usage'],
    [['grant', 'prod-read', '--minutes', '0', '--', 'why'], 'minutes must be'],
    [['grant', 'prod-read', '--other', '--', 'why'], 'usage'],
  ])('refuses %j without asking', async (args, error) => {
    const res = await run(args);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain(error);
    expect(() => eventLines()).toThrow();
  });
});

describe('send', () => {
  it('prints delivered once the reply file says so', async () => {
    mkdirSync(join(home, '.tarfa-box', 'replies'));
    const child = start(['send', 'parent-1', 'hello', 'there']);
    const done = finish(child);
    const line = await until(() => {
      try {
        return eventLines()[0];
      } catch {
        return undefined;
      }
    });
    expect(line).toMatchObject({ k: 'send', to: 'parent-1', body: 'hello there' });
    expect(line.id).toMatch(/^[0-9a-f]{16}$/);
    writeFileSync(join(home, '.tarfa-box', 'replies', `${line.id}.json`), '{"result":"delivered"}');
    const res = await done;
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe('delivered');
  });

  it('prints the reason when the host refuses', async () => {
    mkdirSync(join(home, '.tarfa-box', 'replies'));
    const done = finish(start(['send', 'parent-1', 'hi']));
    const line = await until(() => {
      try {
        return eventLines()[0];
      } catch {
        return undefined;
      }
    });
    writeFileSync(join(home, '.tarfa-box', 'replies', `${line.id}.json`), '{"result":"refused","reason":"not your parent"}');
    const res = await done;
    expect(res.code).toBe(1);
    expect(res.stdout.trim()).toBe('refused: not your parent');
  });

  it('prints one refused line, not a stack trace, when the home is unusable', async () => {
    const file = join(home, 'a-file');
    writeFileSync(file, '');
    const res = await run(['send', 'parent-1', 'hi'], '', { HOME: file });
    expect(res.code).toBe(1);
    expect(res.stdout).toMatch(/^refused: .+\n$/);
    expect(res.stderr).toBe('');
    const inst = await run(['install'], BOX_CHANNEL_SCRIPT, { HOME: file });
    expect(inst.code).toBe(1);
    expect(inst.stdout).toBe('');
    expect(inst.stderr).toMatch(/^install failed: .+\n$/);
  });

  it('gives up after the wait without claiming the message was lost', async () => {
    const res = await run(['send', 'parent-1', 'hi'], '', { TARFA_BOX_SEND_WAIT_MS: '300' });
    expect(res.code).toBe(1);
    expect(res.stdout.trim()).toBe('not confirmed yet; it may still be delivered — do not resend');
  });

  it("waits longer than the host's delivery deadline plus a reconnect", () => {
    expect(BOX_SEND_WAIT_MS).toBeGreaterThanOrEqual(SEND_TIMEOUT_MS + 5000);
    expect(BOX_CHANNEL_SCRIPT).toContain(String(BOX_SEND_WAIT_MS));
  });

  it('refuses an over-long body without appending', async () => {
    const res = await run(['send', 'parent-1', 'x'.repeat(16_385)]);
    expect(res.code).toBe(1);
    expect(res.stdout).toMatch(/^refused: /);
    expect(() => readFileSync(eventsFile())).toThrow();
  });

  it('refuses a bad recipient or an empty body without appending', async () => {
    expect((await run(['send', '../etc', 'hi'])).code).toBe(1);
    expect((await run(['send', 'parent-1'])).code).toBe(1);
    expect(() => readFileSync(eventsFile())).toThrow();
  });

  it('points any other subcommand at tarfa send', async () => {
    const res = await run(['ls']);
    expect(res.code).toBe(2);
    expect(res.stdout.trim()).toBe('inside a box, tarfa only sends to your parent: tarfa send <parent id> "<message>"; and asks for a grant of your role: tarfa grant <grant> [--minutes N] -- <why>');
  });
});

describe('deliver', () => {
  const sessions = () => join(home, '.claude', 'sessions');

  function register(opts: { pid?: number; tmux?: string; peerProtocol?: number; entrypoint?: string; socketPath: string; token?: string }) {
    const pid = opts.pid ?? process.pid;
    mkdirSync(sessions(), { recursive: true });
    writeFileSync(
      join(sessions(), `${pid}.json`),
      JSON.stringify({
        pid,
        tmux: opts.tmux ?? 'main:@0.%0',
        messagingSocketPath: opts.socketPath,
        peerProtocol: opts.peerProtocol ?? 1,
        entrypoint: opts.entrypoint ?? 'cli',
      }),
    );
    if (opts.token) {
      const hash = createHash('sha256').update(opts.socketPath).digest('hex');
      writeFileSync(join(sessions(), `${pid}.${hash}.key`), JSON.stringify({ peerToken: opts.token }));
    }
  }

  function listen(socketPath: string): { received: Promise<string> } {
    const received = new Promise<string>((resolve) => {
      const server = createServer((socket) => {
        let data = '';
        socket.on('data', (d) => (data += d));
        socket.on('end', () => resolve(data));
      });
      servers.push(server);
      server.listen(socketPath);
    });
    return { received };
  }

  it("writes auth and frame to the one live session's socket", async () => {
    const socketPath = join(home, 's.sock');
    const { received } = listen(socketPath);
    register({ socketPath, token: 'tok' });
    await until(() => servers[0]!.listening);
    const res = await run(['deliver'], '{"msgV":1}');
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({ ok: true });
    expect(await received).toBe('{"type":"auth","token":"tok"}\n{"msgV":1}\n');
  });

  it('sends the frame alone when the session has no token', async () => {
    const socketPath = join(home, 's.sock');
    const { received } = listen(socketPath);
    register({ socketPath });
    await until(() => servers[0]!.listening);
    await run(['deliver'], '{"msgV":1}\n');
    expect(await received).toBe('{"msgV":1}\n');
  });

  it('refuses peer protocol 2', async () => {
    register({ socketPath: join(home, 's.sock'), peerProtocol: 2 });
    const res = await run(['deliver'], '{}');
    expect(JSON.parse(res.stdout)).toEqual({ ok: false, reason: 'peer protocol 2 is not supported' });
  });

  it('reports no session, several sessions and an unreachable inbox', async () => {
    expect(JSON.parse((await run(['deliver'], '{}')).stdout)).toEqual({ ok: false, reason: 'no live Claude session' });

    register({ socketPath: join(home, 'a.sock') });
    expect(JSON.parse((await run(['deliver'], '{}')).stdout)).toEqual({ ok: false, reason: 'inbox not reachable' });

    register({ pid: process.ppid, socketPath: join(home, 'b.sock') });
    expect(JSON.parse((await run(['deliver'], '{}')).stdout)).toEqual({ ok: false, reason: 'several Claude sessions' });
  });

  it('ignores a dead pid, another tmux session and prefers interactive over a print run', async () => {
    const socketPath = join(home, 's.sock');
    const { received } = listen(socketPath);
    register({ socketPath });
    register({ pid: process.ppid, socketPath: join(home, 'print.sock'), entrypoint: 'sdk-cli' });
    register({ pid: 2 ** 22 + 12345, socketPath: join(home, 'dead.sock') });
    register({ pid: 1, tmux: 'other:@0.%0', socketPath: join(home, 'other.sock') });
    await until(() => servers[0]!.listening);
    expect(JSON.parse((await run(['deliver'], '{"a":1}')).stdout)).toEqual({ ok: true });
    expect(await received).toBe('{"a":1}\n');
  });
});

describe.skipIf(process.platform !== 'linux')('read', () => {
  async function startReader(offset: string) {
    const child = start(['read', offset]);
    const first = await new Promise<string>((resolve) => child.stdout!.once('data', (d) => resolve(String(d))));
    return { child, first };
  }

  it('starts with the offset, then streams the events file', async () => {
    writeFileSync(eventsFile(), 'abc\n');
    const { child, first } = await startReader('end');
    expect(JSON.parse(first)).toEqual({ k: 'start', offset: 4 });
    const chunks: string[] = [];
    child.stdout!.on('data', (d) => chunks.push(String(d)));
    writeFileSync(eventsFile(), 'abc\nnext\n');
    await until(() => chunks.join('').includes('next'));
    expect(chunks.join('')).toBe('next\n');
  });

  it('sweeps replies older than 10 minutes when it starts', async () => {
    const { old, fresh } = staleAndFreshReplies();
    await startReader('end');
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it('starts when there is no replies directory', async () => {
    const { first } = await startReader('end');
    expect(JSON.parse(first)).toEqual({ k: 'start', offset: 0 });
  });

  it('replays from a given offset', async () => {
    writeFileSync(eventsFile(), 'abc\ndef\n');
    const { child, first } = await startReader('4');
    expect(first.startsWith('{"k":"start","offset":4}\n')).toBe(true);
    const rest = first.slice(first.indexOf('\n') + 1);
    const seen = rest + (rest.includes('def') ? '' : await new Promise<string>((r) => child.stdout!.once('data', (d) => r(String(d)))));
    expect(seen).toBe('def\n');
  });

  it('a second read kills the first', async () => {
    const one = await startReader('end');
    const firstTails = await until(() => (tailsOf(home).length === 1 ? tailsOf(home) : undefined));
    const oneExit = new Promise((r) => one.child.on('close', r));
    await startReader('end');
    await oneExit;
    await until(() => tailsOf(home).length === 1);
    expect(tailsOf(home)).not.toContain(firstTails[0]);
    expect(isAlive(one.child.pid!)).toBe(false);
  });

  it('never kills an unrelated process', async () => {
    // Its argv names the events file but is neither a tail -F nor a channel.cjs read.
    const lookalike = spawn('sh', ['-c', 'sleep 30', 'sh', eventsFile()], { stdio: 'ignore' });
    children.push(lookalike);
    writeFileSync(join(home, '.tarfa-box', 'reader.pid'), String(lookalike.pid));
    const one = await startReader('end');
    const oneExit = new Promise((r) => one.child.on('close', r));
    await startReader('end');
    await oneExit;
    expect(isAlive(lookalike.pid!)).toBe(true);
  });

  it('exits with its tail when stdin closes', async () => {
    const { child } = await startReader('end');
    await until(() => tailsOf(home).length === 1);
    const exited = new Promise((r) => child.on('close', r));
    child.stdin!.end();
    await exited;
    await until(() => tailsOf(home).length === 0);
  });
});

describe('the pruned payload', () => {
  const prune = (claude: unknown) => (createRequire(import.meta.url)(script) as { prune: (c: unknown) => Record<string, unknown> }).prune(claude);
  const junk = { session_id: 's', transcript_path: '/t', cwd: '/c', prompt: 'p', tool_input: { a: 1 }, tool_response: 'r', message: 'm' };
  const task = (over: Record<string, unknown>) => ({ id: 'b1', type: 'shell', status: 'running', description: 'd', command: 'sleep 300', ...over });
  const payloads: unknown[] = [
    undefined,
    null,
    'text',
    {},
    ...[
      [task({})],
      [task({ type: 'subagent' })],
      [task({ type: 'monitor' })],
      [task({ type: 'monitor', server: 'srv' })],
      [task({ status: 'completed' })],
      [task({ type: 'dream' })],
      [task({ type: 'workflow', status: 'pending' })],
      ['junk', null, task({ type: 'cloud session' })],
      [task({ command: 'y'.repeat(5000) })],
    ].map((background_tasks) => ({ background_tasks })),
    { notification_type: 'idle_prompt' },
    { notification_type: 'permission_prompt' },
    { tool_name: 'SendMessage' },
    { tool_name: 'AskUserQuestion' },
    { tool_name: 'ExitPlanMode' },
    { tool_name: 'request_user_input' },
    { tool_name: 'WebFetch', agent_id: 'a1', agent_type: 'claude-code-guide' },
    { tool_name: 'Bash', agent_type: 'general-purpose' },
    { source: 'startup' },
    { source: 'compact' },
    { error: 'overloaded' },
    { error: { type: 'api_error', status: 500 } },
    { last_assistant_message: 'done' },
  ];
  const events = [...HOOK_EVENTS, 'PermissionRequest', 'Other'];
  const flags = [{}, { wasDeferred: true }, { messagedLast: true }, { sentDuringTool: true }, { questionPending: true }, { currentStatus: 'working' as const }, { dismissed: true }, { endedByOsc: true }];

  it('gives attention-decision the same answer', () => {
    let compared = 0;
    for (const claude of payloads) {
      const pruned = typeof claude === 'object' && claude !== null ? prune({ ...claude, ...junk }) : claude;
      for (const event of events) {
        for (const flag of flags) {
          expect(attentionDecision({ event, claude: pruned, wasDeferred: false, ...flag })).toEqual(
            attentionDecision({ event, claude, wasDeferred: false, ...flag }),
          );
          compared++;
        }
      }
    }
    expect(compared).toBeGreaterThan(1000);
  });

  it('keeps nothing but the host fields', () => {
    expect(Object.keys(prune({ ...junk, ...Object.fromEntries(BOX_HOOK_FIELDS.map((f) => [f, 'v'])) })).sort()).toEqual([...BOX_HOOK_FIELDS].sort());
  });
});
