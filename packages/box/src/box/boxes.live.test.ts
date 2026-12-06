import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../config';
import { NodeShell } from '../infrastructure/node-shell';
import { boxPaths, guestExec, type GuestTarget } from '../vm/vm';
import { boxExecFor, createBox, listBoxes, removeBox, type BoxExec } from './boxes';
import { BOX_IMAGE } from './container-args';

// Two real boxes in the real VM: each runs its own Postgres and nginx on the same ports, and a
// memory bomb in one is killed at its cap while both databases keep answering.
const live = process.env.TARFA_BOX_LIVE === '1';
const shell = new NodeShell();
const NAMES = ['lt-a', 'lt-b'] as const;
const TEST_MEM_MIB = 1536;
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
      await createBox(shell, target, { name, memMiB: TEST_MEM_MIB });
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
      const page = await inBox(name, "curl -fsS --noproxy '*' http://127.0.0.1:8080/ | grep -c nginx");
      expect(page.code, `nginx in ${name}: ${page.out}`).toBe(0);
    }
  }, 40 * 60_000);

  it("kills a memory bomb at box A's cap while both databases keep answering", async () => {
    const bomb = await inBox('lt-a', 'docker run --rm alpine tail /dev/zero; echo "exit=$?"', 10 * 60_000);
    expect(bomb.out).toMatch(/^exit=137$/m);
    for (const name of NAMES) {
      const ready = await inBox(name, 'docker exec pg pg_isready -h 127.0.0.1');
      expect(ready.code, `pg_isready in ${name} after the bomb: ${ready.out}`).toBe(0);
    }
  }, 15 * 60_000);
});
