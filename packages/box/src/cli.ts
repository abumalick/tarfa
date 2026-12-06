import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from './config';
import { DEFAULT_ALLOWLIST, readAllowlistExtras } from './egress/default-allowlist';
import { startEgressProxy } from './egress/proxy';
import { NodeShell } from './infrastructure/node-shell';
import { startModelProxy } from './model/proxy';
import { FileUsageStore } from './model/usage';
import { DEFAULT_VM_RESOURCES } from './vm/qemu-args';
import { boxPaths, vmDown, vmStatus, vmUp } from './vm/vm';

const USAGE = 'usage: pnpm box vm up|down|status\n       pnpm box proxies   (foreground; what the tarfa-box-proxies unit runs)';
const KEY_PATH = join(homedir(), '.config', 'tarfa-box', 'anthropic-key');
const UPSTREAM = new URL('https://api.anthropic.com');

function proxiesCommand(): string[] {
  // tsx as a loader in the one node process, so systemd's SIGTERM reaches the proxies' own handler.
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href;
  return [process.execPath, '--import', tsx, fileURLToPath(import.meta.url), 'proxies'];
}

async function runProxies(): Promise<void> {
  const config = await loadConfig();
  const egress = await startEgressProxy({
    port: config.egressPort,
    host: '127.0.0.1',
    list: () => [...DEFAULT_ALLOWLIST, ...readAllowlistExtras()],
    log: (e) => process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), ...e })}\n`),
  });
  const model = await startModelProxy({
    port: config.modelPort,
    upstream: UPSTREAM,
    readKey: () => readFile(KEY_PATH, 'utf8'),
    dailyTokenCap: config.dailyTokenCap,
    usage: new FileUsageStore(),
    now: () => new Date(),
  });
  process.stdout.write(`tarfa-box proxies: egress 127.0.0.1:${egress.port}, model 127.0.0.1:${model.port}\n`);
  const stop = () => {
    // Open tunnels can keep close() waiting; the unit is stopping either way.
    setTimeout(() => process.exit(0), 5000).unref();
    void Promise.all([egress.close(), model.close()]).finally(() => process.exit(0));
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

async function runVm(action: string | undefined): Promise<void> {
  const shell = new NodeShell();
  const config = await loadConfig();
  const paths = boxPaths();
  switch (action) {
    case 'up':
      await vmUp(shell, paths, {
        ...DEFAULT_VM_RESOURCES,
        sshPort: config.sshPort,
        egressPort: config.egressPort,
        modelPort: config.modelPort,
        boxPorts: [],
        proxiesCommand: proxiesCommand(),
      });
      console.log(`box VM up; ssh port 127.0.0.1:${config.sshPort}`);
      return;
    case 'down':
      await vmDown(shell, { paths, sshPort: config.sshPort });
      console.log('box VM and proxies stopped');
      return;
    case 'status': {
      const status = await vmStatus(shell);
      console.log(status.active ? `active${status.rssMiB === undefined ? '' : `, RSS ${status.rssMiB} MiB`}` : 'inactive');
      return;
    }
    default:
      throw new Error(USAGE);
  }
}

async function main(argv: readonly string[]): Promise<void> {
  const [command, action] = argv;
  if (command === 'proxies') return runProxies();
  if (command === 'vm') return runVm(action);
  throw new Error(USAGE);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
