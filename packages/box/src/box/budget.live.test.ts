import { afterAll, describe, it } from 'vitest';
import { loadConfig } from '../config';
import { NodeShell } from '../infrastructure/node-shell';
import { boxPaths, guestExec, vmStatus, type GuestTarget } from '../vm/vm';
import { boxExecFor, createBox, listBoxes, removeBox } from './boxes';

// A measurement, not a check: five boxes, each with an idle Postgres, for ten minutes; then the
// VM's RSS on the host and what holds memory inside it. Run by hand (README, "Memory budget").
const run = process.env.TARFA_BOX_BUDGET === '1';
const shell = new NodeShell();
// Distinctive, so the run never removes a box of the user's.
const NAMES = ['tarfa-bud-1', 'tarfa-bud-2', 'tarfa-bud-3', 'tarfa-bud-4', 'tarfa-bud-5'];
const IDLE_MS = Number(process.env.TARFA_BOX_BUDGET_IDLE_MS ?? 10 * 60_000);
let target: GuestTarget;

async function report(label: string): Promise<void> {
  const status = await vmStatus(shell);
  const guest = await guestExec(
    shell,
    target,
    "free -m; echo; sudo docker stats --no-stream --format '{{.Name}} {{.MemUsage}}'; echo; for c in $(sudo docker ps -q --filter name=^box-); do n=$(sudo docker inspect -f '{{.Name}}' $c); echo \"$n: $(sudo docker exec $c docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' | tr '\\n' ' ')\"; done; echo; ps -eo rss,comm --sort=-rss | head -12",
  );
  console.log(`== ${label}: VM RSS ${status.rssMiB} MiB\n${guest.stdout.toString()}${guest.stderr}`);
}

async function removeBudgetBoxes(): Promise<void> {
  const present = new Set((await listBoxes(shell, target)).map((b) => b.name));
  for (const name of NAMES) if (present.has(name)) await removeBox(shell, target, name);
}

describe.skipIf(!run)('memory budget (manual)', () => {
  afterAll(async () => {
    if (target) await removeBudgetBoxes();
  }, 300_000);

  it('records the VM RSS with five idle boxes running Postgres', async () => {
    target = { paths: boxPaths(), sshPort: (await loadConfig()).sshPort };
    await removeBudgetBoxes();
    await report('before');
    for (const name of NAMES) {
      await createBox(shell, target, { name });
      const box = boxExecFor(shell, target, name);
      let up = await box.run('docker info >/dev/null');
      for (let i = 0; i < 60 && up.code !== 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        up = await box.run('docker info >/dev/null');
      }
      const pg = await box.run('docker run -d --name pg -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17-alpine');
      if (pg.code !== 0) throw new Error(`postgres in ${name}: ${pg.stderr}`);
    }
    await report('all five up');
    await new Promise((resolve) => setTimeout(resolve, IDLE_MS));
    await report(`after ${Math.round(IDLE_MS / 60_000)} min idle`);
  }, 60 * 60_000);
});
