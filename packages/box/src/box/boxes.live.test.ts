import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../config';
import { NodeShell } from '../infrastructure/node-shell';
import { boxPaths, guestExec, type GuestTarget } from '../vm/vm';
import { boxExecFor, createBox, listBoxes, removeBox, type BoxExec, type CreateBoxOptions } from './boxes';
import { BOX_DEFAULTS, BOX_IMAGE } from './container-args';

// Two real boxes in the real VM: each runs its own Postgres and nginx on the same ports, and a
// memory bomb in one is killed at its cap while both databases keep answering.
const live = process.env.TARFA_BOX_LIVE === '1';
const shell = new NodeShell();
const NAMES = ['lt-a', 'lt-b'] as const;
const TEST_MEM_MIB = 1536;
const runtime = process.env.TARFA_BOX_RUNTIME as CreateBoxOptions['runtime'];
if (runtime !== undefined && runtime !== 'privileged' && runtime !== 'sysbox') throw new Error(`TARFA_BOX_RUNTIME: ${runtime}`);
let target: GuestTarget;
const boxes: Record<string, BoxExec> = {};

const cli = fileURLToPath(new URL('../cli.ts', import.meta.url));
const tsx = createRequire(import.meta.url).resolve('tsx/cli');
const runCli = (...args: string[]) => promisify(execFile)(process.execPath, [tsx, cli, ...args], { timeout: 90 * 60_000 });

async function inBox(name: string, cmd: string, timeoutMs = 60_000): Promise<{ code: number; out: string }> {
  const r = await Promise.race([
    boxes[name]!.run(cmd),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out: ${cmd}`)), timeoutMs)),
  ]);
  return { code: r.code, out: `${r.stdout.toString()}${r.stderr}`.trim() };
}

/**
 * The box's OOM counters. `oomKill` (memory.events) counts kills anywhere below the box, whatever
 * fired them; `oom` comes from memory.events.local, so it rises only when the box's own memory.max
 * was hit, not a nested container's limit.
 */
async function oomCounters(name: string): Promise<{ oom: number; oomKill: number }> {
  const events = await inBox(name, 'cat /sys/fs/cgroup/memory.events; echo ---; cat /sys/fs/cgroup/memory.events.local');
  const [hierarchical = '', local = ''] = events.out.split('---');
  const oomKill = /^oom_kill (\d+)$/m.exec(hierarchical)?.[1];
  const oom = /^oom (\d+)$/m.exec(local)?.[1];
  if (events.code !== 0 || oomKill === undefined || oom === undefined) throw new Error(`memory.events in ${name}: ${events.out}`);
  return { oom: Number(oom), oomKill: Number(oomKill) };
}

async function removeTestBoxes(): Promise<void> {
  const present = new Set((await listBoxes(shell, target)).map((b) => b.name));
  for (const name of NAMES) if (present.has(name)) await removeBox(shell, target, name);
}

describe.skipIf(!live)('boxes (live)', () => {
  beforeAll(async () => {
    target = { paths: boxPaths(), sshPort: (await loadConfig()).sshPort };
    await runCli('vm', 'up');
    if ((await guestExec(shell, target, `sudo docker image inspect ${BOX_IMAGE} >/dev/null`)).code !== 0) {
      const started = Date.now();
      await runCli('image', 'build');
      console.log(`image build took ${Math.round((Date.now() - started) / 1000)} s`);
    }
    await removeTestBoxes();
    for (const name of NAMES) {
      await createBox(shell, target, { name, memMiB: TEST_MEM_MIB, runtime });
      boxes[name] = boxExecFor(shell, target, name);
    }
    for (const name of NAMES) {
      let up = await inBox(name, 'docker info >/dev/null && echo up');
      for (let i = 0; i < 60 && up.code !== 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        up = await inBox(name, 'docker info >/dev/null && echo up');
      }
      expect(up.code, `nested dockerd in ${name}: ${up.out}`).toBe(0);
    }
  }, 120 * 60_000);

  afterAll(async () => {
    if (target) await removeTestBoxes();
  }, 120_000);

  it('lists both boxes with their hard memory cap', async () => {
    const listed = (await listBoxes(shell, target)).filter((b) => (NAMES as readonly string[]).includes(b.name));
    expect(listed.map((b) => b.name).sort()).toEqual([...NAMES]);
    for (const box of listed) expect(box).toMatchObject({ state: 'running', memMiB: TEST_MEM_MIB });
  });

  it(`runs each box under ${runtime ?? BOX_DEFAULTS.runtime}`, async () => {
    const sysbox = (runtime ?? BOX_DEFAULTS.runtime) === 'sysbox';
    for (const name of NAMES) {
      const inspect = await guestExec(shell, target, `sudo docker inspect -f '{{.HostConfig.Runtime}}' box-${name}`);
      expect(inspect.stdout.toString().trim(), `runtime of ${name}: ${inspect.stderr}`).toBe(sysbox ? 'sysbox-runc' : 'runc');
      if (!sysbox) continue;
      // Root in the box, the agent's worst case: a privileged box could write core_pattern and be root in the VM.
      const probe = await guestExec(
        shell,
        target,
        `sudo docker exec box-${name} sh -c 'cat /proc/self/uid_map; v=$(cat /proc/sys/kernel/core_pattern); if echo "$v" > /proc/sys/kernel/core_pattern; then echo core_pattern=written; else echo core_pattern=refused; fi'`,
      );
      const out = probe.stdout.toString();
      expect(out, `${name}: ${out}${probe.stderr}`).toMatch(/^core_pattern=refused$/m);
      expect(out.split('\n')[0]!.trim().split(/\s+/), `${name} uid_map`).not.toEqual(['0', '0', '4294967295']);
    }
  });

  it('runs Postgres on 5432 and nginx on 8080 in both boxes with no clash', async () => {
    for (const name of NAMES) {
      const pg = await inBox(name, 'docker run -d --name pg -e POSTGRES_HOST_AUTH_METHOD=trust -p 5432:5432 postgres:17-alpine', 15 * 60_000);
      expect(pg.code, `postgres in ${name}: ${pg.out}`).toBe(0);
      const web = await inBox(name, 'docker run -d --name web -p 8080:80 nginx:alpine', 15 * 60_000);
      expect(web.code, `nginx in ${name}: ${web.out}`).toBe(0);
    }
    for (const name of NAMES) {
      const ready = await inBox(name, 'for i in $(seq 60); do docker exec pg pg_isready -h 127.0.0.1 && exit 0; sleep 1; done; exit 1', 120_000);
      expect(ready.code, `pg_isready in ${name}: ${ready.out}`).toBe(0);
      const page = await inBox(name, "curl -fsS http://127.0.0.1:8080/ | grep -c nginx");
      expect(page.code, `nginx in ${name}: ${page.out}`).toBe(0);
    }
  }, 40 * 60_000);

  it("kills a memory bomb at box A's own cap while both databases keep answering", async () => {
    const before = { a: await oomCounters('lt-a'), b: await oomCounters('lt-b') };
    const bomb = await inBox('lt-a', 'docker run --rm alpine tail /dev/zero; echo "exit=$?"', 10 * 60_000);
    expect(bomb.out).toMatch(/^exit=137$/m);
    const after = { a: await oomCounters('lt-a'), b: await oomCounters('lt-b') };
    console.log(`oom counters before ${JSON.stringify(before)} after ${JSON.stringify(after)}`);
    expect(after.a.oom, "box A's own memory cap fired").toBeGreaterThan(before.a.oom);
    expect(after.a.oomKill, "the kill happened inside box A").toBeGreaterThan(before.a.oomKill);
    expect(after.b).toEqual(before.b);
    for (const name of NAMES) {
      const ready = await inBox(name, 'docker exec pg pg_isready -h 127.0.0.1');
      expect(ready.code, `pg_isready in ${name} after the bomb: ${ready.out}`).toBe(0);
    }
  }, 15 * 60_000);

  it('starts claude in the tmux session with the control dir\'s flags, and continues it after a restart', async () => {
    const claudeArgv = `for p in $(pgrep -x claude); do tr '\\0' ' ' </proc/$p/cmdline; echo; done`;
    // A brief that starts with `-`, as a markdown list does: claude must not take it for an option.
    const ready = await inBox(
      'lt-a',
      'c=~/.tarfa-box; mkdir -p $c && printf sonnet >$c/model && printf live-a >$c/name && printf "Be brief." >$c/notes.md && printf -- "- Reply with the single word ok." >$c/brief.md && touch $c/ready',
    );
    expect(ready.code, ready.out).toBe(0);
    // Long enough for the pane to start claude, and to show it if claude failed.
    await new Promise((resolve) => setTimeout(resolve, 20_000));
    const session = await inBox('lt-a', 'tmux -L box has-session -t main && tmux -L box capture-pane -p -t main');
    expect(session.code, session.out).toBe(0);
    console.log(`lt-a pane after ready:\n${session.out}`);
    expect(session.out, 'claude starts without calling Anthropic directly').not.toContain('Unable to connect');
    expect(session.out, 'claude takes every flag the control dir gives').not.toMatch(/unknown option|error: /i);
    const argv = await inBox('lt-a', claudeArgv);
    expect(argv.out).toContain('--model sonnet --name live-a --append-system-prompt Be brief. -- - Reply with the single word ok.');
    expect((await inBox('lt-a', 'ls ~/.tarfa-box')).out.split('\n')).toContain('started');

    // A restart continues the session and does not hand claude the brief again.
    const restart = await guestExec(shell, target, 'sudo docker restart box-lt-a');
    expect(restart.code, restart.stderr).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 30_000));
    const after = await inBox('lt-a', claudeArgv);
    console.log(`lt-a claude after restart: ${after.out}`);
    expect(after.out).toContain('--continue --model sonnet --name live-a --append-system-prompt Be brief.');
    expect(after.out).not.toContain('Reply with the single word');
    const pane = await inBox('lt-a', 'tmux -L box capture-pane -p -t main');
    console.log(`lt-a pane after restart:\n${pane.out}`);
    expect(pane.out).not.toMatch(/unknown option|error: /i);
  }, 180_000);
});
