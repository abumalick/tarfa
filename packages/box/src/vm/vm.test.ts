import { describe, expect, it } from 'vitest';
import type { Shell, ShellResult } from '../ports/shell';
import { boxPaths, vmDown, vmStatus, vmUp, type VmUpConfig } from './vm';

type Call = { cmd: string; args: readonly string[]; input?: Buffer };
type Responder = (call: Call) => Partial<ShellResult> | undefined;

const IMAGE = 'ubuntu-24.04-minimal-cloudimg-amd64.img';
const HASH = 'a'.repeat(64);

class FakeShell implements Shell {
  calls: Call[] = [];
  present = new Set<string>();
  states = new Map<string, string>();
  constructor(private readonly respond: Responder = () => undefined) {}

  async run(cmd: string, args: readonly string[], opts?: { input?: Buffer }): Promise<ShellResult> {
    const call = { cmd, args, input: opts?.input };
    this.calls.push(call);
    const custom = this.respond(call);
    if (custom) return { code: 0, stdout: Buffer.alloc(0), stderr: '', ...custom };
    return { code: this.defaultCode(call), stdout: Buffer.from(this.defaultOut(call) ?? ''), stderr: '' };
  }

  private defaultCode(c: Call): number {
    if (c.cmd === 'test' && c.args[0] === '-f') return this.present.has(c.args[1]!) ? 0 : 1;
    if (c.cmd === 'systemctl' && c.args[1] === 'is-active') return this.states.get(c.args[2]!) === 'active' ? 0 : 3;
    return 0;
  }

  private defaultOut(c: Call): string | undefined {
    if (c.cmd === 'systemctl' && c.args[1] === 'is-active') return `${this.states.get(c.args[2]!) ?? 'inactive'}\n`;
    if (c.cmd === 'curl' && c.args.at(-1)?.endsWith('SHA256SUMS')) return `${'b'.repeat(64)} *other.img\n${HASH} *${IMAGE}\n`;
    if (c.cmd === 'sha256sum') return `${HASH}  ${c.args[0]}\n`;
    if (c.cmd === 'cat' && c.args[0]?.endsWith('.pub')) return 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFake tarfa-box\n';
    return undefined;
  }

  index(pred: (c: Call) => boolean): number {
    return this.calls.findIndex(pred);
  }
}

const paths = boxPaths('/state');
const cfg: VmUpConfig = {
  sshPort: 47122,
  egressPort: 47128,
  modelPort: 47180,
  memMiB: 16384,
  cpus: 8,
  boxPorts: [],
  proxiesCommand: ['/usr/bin/node', '/pkg/tsx/cli.mjs', '/pkg/src/cli.ts', 'proxies'],
  pollMs: 0,
};

const startsUnit = (unit: string) => (c: Call) => c.cmd === 'systemd-run' && c.args.includes(`--unit=${unit}`);

function readyShell(respond?: Responder): FakeShell {
  const shell = new FakeShell(respond);
  for (const p of [paths.baseImage, paths.disk, paths.key, paths.seedIso]) shell.present.add(p);
  return shell;
}

describe('vmUp', () => {
  it('refuses when /dev/kvm is not usable, before starting anything', async () => {
    const shell = new FakeShell((c) => (c.cmd === 'test' && c.args.includes('/dev/kvm') ? { code: 1 } : undefined));
    await expect(vmUp(shell, paths, cfg)).rejects.toThrow('KVM is not available (/dev/kvm)');
    expect(shell.index((c) => c.cmd === 'systemd-run')).toBe(-1);
  });

  it('starts the proxies unit before the VM unit', async () => {
    const shell = readyShell();
    await vmUp(shell, paths, cfg);
    const proxies = shell.index(startsUnit('tarfa-box-proxies'));
    const vm = shell.index(startsUnit('tarfa-box-vm'));
    expect(proxies).toBeGreaterThanOrEqual(0);
    expect(vm).toBeGreaterThan(proxies);
    expect(shell.calls[proxies]!.args).toEqual([
      '--user',
      '--unit=tarfa-box-proxies',
      '-p',
      'MemoryMax=1G',
      '--',
      ...cfg.proxiesCommand,
    ]);
  });

  it('runs QEMU in its own capped unit on a restricted netdev', async () => {
    const shell = readyShell();
    await vmUp(shell, paths, cfg);
    const args = shell.calls[shell.index(startsUnit('tarfa-box-vm'))]!.args;
    expect(args.slice(0, 7)).toEqual([
      '--user',
      '--unit=tarfa-box-vm',
      '-p',
      'MemoryMax=16G',
      '-p',
      'CPUQuota=800%',
      '--',
    ]);
    expect(args[7]).toBe('qemu-system-x86_64');
    expect(args[args.indexOf('-netdev') + 1]).toContain('restrict=on');
  });

  it('waits for both proxy ports before starting QEMU', async () => {
    const shell = readyShell();
    await vmUp(shell, paths, cfg);
    const vm = shell.index(startsUnit('tarfa-box-vm'));
    for (const port of [cfg.egressPort, cfg.modelPort]) {
      const probe = shell.index((c) => c.cmd === 'bash' && c.args.join(' ').includes(`/dev/tcp/127.0.0.1/${port}`));
      expect(probe).toBeGreaterThanOrEqual(0);
      expect(probe).toBeLessThan(vm);
    }
  });

  it('does not start a unit that is already active', async () => {
    const shell = readyShell();
    shell.states.set('tarfa-box-proxies', 'active');
    shell.states.set('tarfa-box-vm', 'active');
    await vmUp(shell, paths, cfg);
    expect(shell.index((c) => c.cmd === 'systemd-run')).toBe(-1);
  });

  it('resets a failed unit before starting it again', async () => {
    const shell = readyShell();
    shell.states.set('tarfa-box-proxies', 'failed');
    await vmUp(shell, paths, cfg);
    const reset = shell.index(
      (c) => c.cmd === 'systemctl' && c.args.join(' ') === '--user reset-failed tarfa-box-proxies',
    );
    expect(reset).toBeGreaterThanOrEqual(0);
    expect(reset).toBeLessThan(shell.index(startsUnit('tarfa-box-proxies')));
  });

  it('does not re-download the image or re-create the disk when they exist', async () => {
    const shell = readyShell();
    await vmUp(shell, paths, cfg);
    expect(shell.index((c) => c.cmd === 'curl')).toBe(-1);
    expect(shell.index((c) => c.cmd === 'qemu-img')).toBe(-1);
    expect(shell.index((c) => c.cmd === 'ssh-keygen')).toBe(-1);
  });

  it('downloads the image to a temporary name and keeps it only once its SHA256 matches', async () => {
    const shell = new FakeShell();
    await vmUp(shell, paths, cfg);
    const download = shell.index((c) => c.cmd === 'curl' && c.args.includes(`${paths.baseImage}.part`));
    const check = shell.index((c) => c.cmd === 'sha256sum' && c.args[0] === `${paths.baseImage}.part`);
    const keep = shell.index((c) => c.cmd === 'mv' && c.args.join(' ') === `${paths.baseImage}.part ${paths.baseImage}`);
    expect(download).toBeGreaterThanOrEqual(0);
    expect(check).toBeGreaterThan(download);
    expect(keep).toBeGreaterThan(check);
    const overlay = shell.calls[shell.index((c) => c.cmd === 'qemu-img')]!.args;
    expect(overlay).toEqual(['create', '-f', 'qcow2', '-F', 'qcow2', '-b', paths.baseImage, paths.disk, '80G']);
    expect(shell.index((c) => c.cmd === 'ssh-keygen')).toBeGreaterThanOrEqual(0);
    expect(shell.index((c) => c.cmd === 'genisoimage')).toBeGreaterThanOrEqual(0);
  });

  it('refuses an image whose SHA256 does not match and never keeps it', async () => {
    const shell = new FakeShell((c) => (c.cmd === 'sha256sum' ? { stdout: Buffer.from(`${'c'.repeat(64)}  x\n`) } : undefined));
    await expect(vmUp(shell, paths, cfg)).rejects.toThrow(/SHA256/);
    expect(shell.index((c) => c.cmd === 'mv')).toBe(-1);
    expect(shell.index((c) => c.cmd === 'systemd-run' && c.args.includes('--unit=tarfa-box-vm'))).toBe(-1);
  });

  it('waits for cloud-init and accepts "done with recoverable errors"', async () => {
    const shell = readyShell((c) =>
      c.cmd === 'ssh' && c.args.at(-1) === 'cloud-init status --wait' ? { code: 2 } : undefined,
    );
    await vmUp(shell, paths, cfg);
    expect(shell.index((c) => c.cmd === 'ssh' && c.args.at(-1) === 'cloud-init status --wait')).toBeGreaterThan(
      shell.index(startsUnit('tarfa-box-vm')),
    );
  });

  it('fails clearly when cloud-init fails', async () => {
    const shell = readyShell((c) =>
      c.cmd === 'ssh' && c.args.at(-1) === 'cloud-init status --wait' ? { code: 1, stdout: Buffer.from('status: error') } : undefined,
    );
    await expect(vmUp(shell, paths, cfg)).rejects.toThrow(/cloud-init failed.*status: error/);
  });

  it('gives up on SSH after the boot timeout', async () => {
    const shell = readyShell((c) => (c.cmd === 'ssh' ? { code: 255, stderr: 'Connection refused' } : undefined));
    await expect(vmUp(shell, paths, { ...cfg, bootTimeoutMs: 20 })).rejects.toThrow(/SSH.*not answer/);
  });

  it('logs in with the dedicated key and known_hosts only', async () => {
    const shell = readyShell();
    await vmUp(shell, paths, cfg);
    const ssh = shell.calls[shell.index((c) => c.cmd === 'ssh')]!.args.join(' ');
    expect(ssh).toContain(`-i ${paths.key}`);
    expect(ssh).toContain('-F /dev/null');
    expect(ssh).toContain('IdentitiesOnly=yes');
    expect(ssh).toContain('BatchMode=yes');
    expect(ssh).toContain('StrictHostKeyChecking=accept-new');
    expect(ssh).toContain(`UserKnownHostsFile=${paths.knownHosts}`);
    expect(ssh).toContain('-p 47122 boxadmin@127.0.0.1');
  });
});

describe('vmDown', () => {
  it('stops the VM, then the proxies', async () => {
    const shell = new FakeShell();
    await vmDown(shell, { paths, sshPort: 47122 });
    const stopVm = shell.index((c) => c.cmd === 'systemctl' && c.args.join(' ') === '--user stop tarfa-box-vm');
    const stopProxies = shell.index((c) => c.cmd === 'systemctl' && c.args.join(' ') === '--user stop tarfa-box-proxies');
    expect(stopVm).toBeGreaterThanOrEqual(0);
    expect(stopProxies).toBeGreaterThan(stopVm);
  });
});

describe('vmStatus', () => {
  it('reports an inactive VM', async () => {
    const shell = new FakeShell();
    expect(await vmStatus(shell)).toEqual({ active: false });
  });

  it('reports the QEMU RSS of an active VM', async () => {
    const shell = new FakeShell((c) => {
      if (c.cmd === 'systemctl' && c.args.includes('show')) return { stdout: Buffer.from('ActiveState=active\nMainPID=4242\n') };
      if (c.cmd === 'ps') return { stdout: Buffer.from(' 786432\n') };
      return undefined;
    });
    expect(await vmStatus(shell)).toEqual({ active: true, rssMiB: 768 });
    expect(shell.calls.find((c) => c.cmd === 'ps')!.args).toEqual(['-o', 'rss=', '-p', '4242']);
  });
});
