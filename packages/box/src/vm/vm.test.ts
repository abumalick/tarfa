import { describe, expect, it } from 'vitest';
import type { Shell, ShellResult } from '../ports/shell';
import { DEFAULT_VM_RESOURCES } from './qemu-args';
import { boxPaths, SYSBOX_DEB_SHA256, SYSBOX_DEB_URL, SYSBOX_VERSION, vmDown, vmStatus, vmUp, type VmUpConfig } from './vm';

type Call = { cmd: string; args: readonly string[]; input?: Buffer };
type Responder = (call: Call) => Partial<ShellResult> | undefined;

const IMAGE = 'ubuntu-24.04-minimal-cloudimg-amd64.img';
const HASH = 'a'.repeat(64);

class FakeShell implements Shell {
  calls: Call[] = [];
  present = new Set<string>();
  /** A unit's state; a list is read one entry per query, the last one sticking. */
  states = new Map<string, string | string[]>();
  /** Ports something other than the proxies already listens on. */
  squatted = new Set<number>();
  constructor(private readonly respond: Responder = () => undefined) {}

  async run(cmd: string, args: readonly string[], opts?: { input?: Buffer }): Promise<ShellResult> {
    const call = { cmd, args, input: opts?.input };
    this.calls.push(call);
    const custom = this.respond(call);
    if (custom) return { code: 0, stdout: Buffer.alloc(0), stderr: '', ...custom };
    if (cmd === 'systemctl' && args[1] === 'is-active') {
      const state = this.state(args[2]!);
      return { code: state === 'active' ? 0 : 3, stdout: Buffer.from(`${state}\n`), stderr: '' };
    }
    const portProbe = cmd === 'bash' ? /\/dev\/tcp\/127\.0\.0\.1\/(\d+)/.exec(args.join(' ')) : null;
    if (portProbe) {
      const proxies = this.states.get('tarfa-box-proxies');
      const listening = this.squatted.has(Number(portProbe[1])) || proxies === 'active';
      return { code: listening ? 0 : 1, stdout: Buffer.alloc(0), stderr: '' };
    }
    if (cmd === 'systemd-run') this.states.set(args[1]!.slice('--unit='.length), 'active');
    if (cmd === '/usr/bin/nc') return { code: 1, stdout: Buffer.alloc(0), stderr: 'OpenBSD netcat (Debian patchlevel 1.226-1ubuntu2)\nusage: nc [-46CDdFhklNnrStUuvZz]\n' };
    return { code: this.defaultCode(call), stdout: Buffer.from(this.defaultOut(call) ?? ''), stderr: '' };
  }

  private state(unit: string): string {
    const s = this.states.get(unit) ?? 'inactive';
    if (typeof s === 'string') return s;
    return s.length > 1 ? s.shift()! : s[0]!;
  }

  private defaultCode(c: Call): number {
    if (c.cmd === 'test' && c.args[0] === '-f') return this.present.has(c.args[1]!) ? 0 : 1;
    return 0;
  }

  private defaultOut(c: Call): string | undefined {
    if (c.cmd === 'ssh' && c.args.at(-1)?.startsWith('dpkg-query')) return `install ok installed ${SYSBOX_VERSION}.linux`;
    if (c.cmd === 'qemu-img' && c.args[0] === 'info') return '{"format": "qcow2", "virtual-size": 3758096384}';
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
  ...DEFAULT_VM_RESOURCES,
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
      '-p',
      'TasksMax=256',
      '--',
      ...cfg.proxiesCommand,
    ]);
  });

  it('runs QEMU in its own capped unit on a restricted netdev', async () => {
    const shell = readyShell();
    await vmUp(shell, paths, cfg);
    const args = shell.calls[shell.index(startsUnit('tarfa-box-vm'))]!.args;
    expect(args.slice(0, 11)).toEqual([
      '--user',
      '--unit=tarfa-box-vm',
      '-p',
      'MemoryMax=16384M',
      '-p',
      'MemorySwapMax=0',
      '-p',
      'TasksMax=512',
      '-p',
      'CPUQuota=800%',
      '--',
    ]);
    expect(args[11]).toBe('/usr/bin/qemu-system-x86_64');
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
    const overlay = shell.calls[shell.index((c) => c.cmd === 'qemu-img' && c.args[0] === 'create')]!.args;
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
  it('derives the VM unit memory cap from the guest memory, with no swap', async () => {
    const shell = readyShell();
    await vmUp(shell, paths, { ...cfg, memMiB: 4096, cpus: 2 });
    const args = shell.calls[shell.index(startsUnit('tarfa-box-vm'))]!.args;
    expect(args).toEqual(expect.arrayContaining(['MemoryMax=5120M', 'MemorySwapMax=0', 'CPUQuota=200%']));
    expect(args[args.indexOf('-m') + 1]).toBe('4096');
  });

  it('keeps the default host bound at 16G', () => {
    expect(DEFAULT_VM_RESOURCES.memMiB + 1024).toBe(16 * 1024);
  });

  it('refuses when /usr/bin/nc is not OpenBSD netcat, before starting anything', async () => {
    const shell = new FakeShell((c) => (c.cmd === '/usr/bin/nc' ? { code: 1, stderr: 'GNU netcat 0.7.1' } : undefined));
    await expect(vmUp(shell, paths, cfg)).rejects.toThrow(/OpenBSD netcat/);
    expect(shell.index((c) => c.cmd === 'systemd-run')).toBe(-1);
  });

  it('refuses when /usr/bin/nc is missing', async () => {
    const shell = new FakeShell((c) => (c.cmd === 'test' && c.args.join(' ') === '-x /usr/bin/nc' ? { code: 1 } : undefined));
    await expect(vmUp(shell, paths, cfg)).rejects.toThrow(/\/usr\/bin\/nc/);
  });

  it('refuses proxy ports held by something other than the proxies unit', async () => {
    // The unit dies at once while something else answers on its ports.
    const shell = readyShell((c) =>
      c.cmd === 'systemctl' && c.args[1] === 'is-active' && c.args[2] === 'tarfa-box-proxies'
        ? { code: 3, stdout: Buffer.from('failed\n') }
        : undefined,
    );
    await expect(vmUp(shell, paths, cfg)).rejects.toThrow(/tarfa-box-proxies is not running/);
    expect(shell.index(startsUnit('tarfa-box-vm'))).toBe(-1);
  });

  it('does not trust an SSH answer while the VM unit is not running', async () => {
    const shell = readyShell((c) =>
      c.cmd === 'systemctl' && c.args[1] === 'is-active' && c.args[2] === 'tarfa-box-vm'
        ? { code: 3, stdout: Buffer.from('inactive\n') }
        : undefined,
    );
    await expect(vmUp(shell, paths, cfg)).rejects.toThrow(/tarfa-box-vm is not running/);
  });

  it('waits out a deactivating unit before starting it again', async () => {
    const shell = readyShell();
    shell.states.set('tarfa-box-proxies', ['deactivating', 'deactivating', 'inactive']);
    await vmUp(shell, paths, cfg);
    expect(shell.index(startsUnit('tarfa-box-proxies'))).toBeGreaterThanOrEqual(0);
  });

  it('gives up on a unit that stays deactivating', async () => {
    const shell = readyShell();
    shell.states.set('tarfa-box-proxies', 'deactivating');
    await expect(vmUp(shell, paths, cfg)).rejects.toThrow(/tarfa-box-proxies is still stopping/);
  });

  it('downloads over HTTPS only, with a time limit', async () => {
    const shell = new FakeShell();
    await vmUp(shell, paths, cfg);
    const curls = shell.calls.filter((c) => c.cmd === 'curl');
    expect(curls).toHaveLength(2);
    for (const c of curls) {
      expect(c.args.join(' ')).toContain('--proto =https --proto-redir =https');
      expect(c.args).toContain('--max-time');
    }
  });

  it('refuses proxy ports already taken before starting the proxies', async () => {
    const shell = readyShell();
    shell.squatted.add(cfg.modelPort);
    await expect(vmUp(shell, paths, cfg)).rejects.toThrow(/127\.0\.0\.1:47180 is already in use/);
    expect(shell.index(startsUnit('tarfa-box-proxies'))).toBe(-1);
    expect(shell.index(startsUnit('tarfa-box-vm'))).toBe(-1);
  });

  it('refuses when QEMU is not installed at its absolute path', async () => {
    const shell = new FakeShell((c) =>
      c.cmd === 'test' && c.args.join(' ') === '-x /usr/bin/qemu-system-x86_64' ? { code: 1 } : undefined,
    );
    await expect(vmUp(shell, paths, cfg)).rejects.toThrow(/\/usr\/bin\/qemu-system-x86_64/);
    expect(shell.index((c) => c.cmd === 'systemd-run')).toBe(-1);
  });

  it.each([
    ['a base image that is not qcow2', '{"format": "raw"}', /not qcow2/],
    ['a base image with an external data file', '{"format": "qcow2", "format-specific": {"type": "qcow2", "data": {"data-file": "/dev/sda"}}}', /data file/],
  ])('refuses %s', async (_name, info, message) => {
    const shell = new FakeShell((c) => (c.cmd === 'qemu-img' && c.args[0] === 'info' ? { stdout: Buffer.from(info) } : undefined));
    await expect(vmUp(shell, paths, cfg)).rejects.toThrow(message);
    expect(shell.index((c) => c.cmd === 'mv')).toBe(-1);
  });

  it('reads the image info as qcow2, never probing the format', async () => {
    const shell = new FakeShell();
    await vmUp(shell, paths, cfg);
    const info = shell.calls.find((c) => c.cmd === 'qemu-img' && c.args[0] === 'info')!;
    expect(info.args).toEqual(['info', '-f', 'qcow2', '--output=json', `${paths.baseImage}.part`]);
  });

  it('refuses a base image that has a backing file', async () => {
    const shell = new FakeShell((c) =>
      c.cmd === 'qemu-img' && c.args[0] === 'info'
        ? { stdout: Buffer.from('{"format": "qcow2", "backing-filename": "/etc/shadow"}') }
        : undefined,
    );
    await expect(vmUp(shell, paths, cfg)).rejects.toThrow(/backing file/);
    expect(shell.index((c) => c.cmd === 'mv')).toBe(-1);
  });

  it('makes the state directory private even when it exists', async () => {
    const shell = readyShell();
    await vmUp(shell, paths, cfg);
    expect(shell.index((c) => c.cmd === 'chmod' && c.args.join(' ') === `700 ${paths.stateDir}`)).toBeGreaterThanOrEqual(0);
  });

  describe('Sysbox', () => {
    const deb = `${paths.stateDir}/sysbox-ce_${SYSBOX_VERSION}.linux_amd64.deb`;
    const DEB_BYTES = Buffer.from('deb bytes');
    const isProbe = (c: Call) => c.cmd === 'ssh' && c.args.at(-1)!.startsWith('dpkg-query');
    const isInstall = (c: Call) => c.cmd === 'ssh' && c.args.at(-1)!.includes('apt-get install');
    const missing: Responder = (c) => {
      if (isProbe(c)) return { code: 1 };
      if (c.cmd === 'sha256sum') return { stdout: Buffer.from(`${SYSBOX_DEB_SHA256}  ${c.args[0]}\n`) };
      if (c.cmd === 'cat' && c.args[0] === deb) return { stdout: DEB_BYTES };
      return undefined;
    };

    it('leaves an installed Sysbox of the pinned version alone', async () => {
      const shell = readyShell();
      await vmUp(shell, paths, cfg);
      expect(shell.index(isProbe)).toBeGreaterThan(shell.index((c) => c.cmd === 'ssh' && c.args.at(-1) === 'cloud-init status --wait'));
      expect(shell.index((c) => c.cmd === 'curl' && c.args.includes(SYSBOX_DEB_URL))).toBe(-1);
      expect(shell.index(isInstall)).toBe(-1);
    });

    it('downloads the pinned .deb on the host, checks its SHA256 and installs it in the guest', async () => {
      const shell = readyShell(missing);
      await vmUp(shell, paths, cfg);
      const download = shell.calls.find((c) => c.cmd === 'curl' && c.args.includes(SYSBOX_DEB_URL))!;
      expect(download.args).toEqual(expect.arrayContaining(['--proto', '=https', '-o', `${deb}.part`]));
      expect(shell.index((c) => c.cmd === 'mv' && c.args.join(' ') === `${deb}.part ${deb}`)).toBeGreaterThan(
        shell.index((c) => c.cmd === 'sha256sum' && c.args[0] === `${deb}.part`),
      );
      const install = shell.calls.find(isInstall)!;
      expect(install.input).toEqual(DEB_BYTES);
      expect(install.args.at(-1)).toContain('sysbox-runc');
    });

    it('installs again over a half-configured package', async () => {
      const shell = readyShell((c) => (isProbe(c) ? { stdout: Buffer.from(`install ok half-configured ${SYSBOX_VERSION}.linux`) } : missing(c)));
      await vmUp(shell, paths, cfg);
      expect(shell.index(isInstall)).toBeGreaterThanOrEqual(0);
    });

    it('installs from the cached .deb without downloading it again', async () => {
      const shell = readyShell(missing);
      shell.present.add(deb);
      await vmUp(shell, paths, cfg);
      expect(shell.index((c) => c.cmd === 'curl' && c.args.includes(SYSBOX_DEB_URL))).toBe(-1);
      expect(shell.index(isInstall)).toBeGreaterThanOrEqual(0);
    });

    it('refuses a .deb whose SHA256 does not match and never keeps or installs it', async () => {
      const shell = readyShell((c) => (c.cmd === 'sha256sum' ? { stdout: Buffer.from(`${'0'.repeat(64)}  x\n`) } : missing(c)));
      await expect(vmUp(shell, paths, cfg)).rejects.toThrow(/Sysbox .*SHA256 mismatch/);
      expect(shell.index((c) => c.cmd === 'rm' && c.args.includes(`${deb}.part`))).toBeGreaterThanOrEqual(0);
      expect(shell.index((c) => c.cmd === 'mv')).toBe(-1);
      expect(shell.index(isInstall)).toBe(-1);
    });

    it('refuses to install while containers exist in the VM, before downloading anything', async () => {
      const shell = readyShell((c) =>
        c.cmd === 'ssh' && c.args.at(-1) === 'sudo docker ps -aq' ? { stdout: Buffer.from('abc123\ndef456\n') } : missing(c),
      );
      await expect(vmUp(shell, paths, cfg)).rejects.toThrow(
        '2 containers exist in the VM; remove them with `pnpm box rm <name>` before Sysbox can install',
      );
      expect(shell.index((c) => c.cmd === 'curl' && c.args.includes(SYSBOX_DEB_URL))).toBe(-1);
      expect(shell.index(isInstall)).toBe(-1);
    });

    it('names a single container in the singular', async () => {
      const shell = readyShell((c) =>
        c.cmd === 'ssh' && c.args.at(-1) === 'sudo docker ps -aq' ? { stdout: Buffer.from('abc123\n') } : missing(c),
      );
      await expect(vmUp(shell, paths, cfg)).rejects.toThrow('1 container exists in the VM;');
    });

    it('refuses a cached .deb whose SHA256 no longer matches and drops it', async () => {
      const shell = readyShell((c) =>
        c.cmd === 'sha256sum' && c.args[0] === deb ? { stdout: Buffer.from(`${'0'.repeat(64)}  ${deb}\n`) } : missing(c),
      );
      shell.present.add(deb);
      await expect(vmUp(shell, paths, cfg)).rejects.toThrow(/Sysbox .*SHA256 mismatch/);
      expect(shell.index((c) => c.cmd === 'rm' && c.args.includes(deb))).toBeGreaterThanOrEqual(0);
      expect(shell.index((c) => c.cmd === 'cat' && c.args[0] === deb)).toBe(-1);
      expect(shell.index(isInstall)).toBe(-1);
    });

    it('fails clearly when the install fails', async () => {
      const shell = readyShell((c) => (isInstall(c) ? { code: 100, stderr: 'E: broken' } : missing(c)));
      await expect(vmUp(shell, paths, cfg)).rejects.toThrow('Sysbox install failed (exit 100):\nE: broken');
    });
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
