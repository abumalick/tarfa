import { describe, expect, it } from 'vitest';
import { DEFAULT_VM_RESOURCES, qemuArgs, type VmConfig } from './qemu-args';

const base: VmConfig = {
  disk: '/state/vm.qcow2',
  seedIso: '/state/seed.iso',
  ...DEFAULT_VM_RESOURCES,
  sshPort: 47122,
  boxPorts: [],
  egressPort: 47128,
  modelPort: 47180,
};

function netdev(args: string[]): string {
  const i = args.indexOf('-netdev');
  expect(i).toBeGreaterThanOrEqual(0);
  expect(args.filter((a) => a === '-netdev')).toHaveLength(1);
  return args[i + 1]!;
}

const configs: VmConfig[] = [
  base,
  { ...base, boxPorts: [{ host: 3000, guest: 3000 }, { host: 18080, guest: 8080 }] },
  { ...base, sshPort: 2222, egressPort: 1000, modelPort: 2000, memMiB: 4096, cpus: 2 },
];

describe('qemuArgs', () => {
  it.each(configs)('keeps the netdev restricted for %#', (c) => {
    const options = netdev(qemuArgs(c)).split(',');
    expect(options[0]).toBe('user');
    expect(options).toContain('restrict=on');
    expect(options).toContain('ipv6=off');
  });

  it.each(configs)('binds every hostfwd to 127.0.0.1 for %#', (c) => {
    const forwards = netdev(qemuArgs(c))
      .split(',')
      .filter((o) => o.startsWith('hostfwd='));
    expect(forwards).toHaveLength(1 + c.boxPorts.length);
    for (const f of forwards) expect(f).toMatch(/^hostfwd=tcp:127\.0\.0\.1:\d+-:\d+$/);
    expect(forwards).toContain(`hostfwd=tcp:127.0.0.1:${c.sshPort}-:22`);
    for (const p of c.boxPorts) expect(forwards).toContain(`hostfwd=tcp:127.0.0.1:${p.host}-:${p.guest}`);
  });

  it.each(configs)('has exactly the two guestfwds to the host proxies for %#', (c) => {
    const forwards = netdev(qemuArgs(c))
      .split(',')
      .filter((o) => o.startsWith('guestfwd='));
    expect(forwards).toHaveLength(2);
    expect(forwards[0]).toMatch(new RegExp(`^guestfwd=tcp:10\\.0\\.2\\.100:3128-cmd:\/usr\/bin\/nc -N 127\\.0\\.0\\.1 ${c.egressPort}$`));
    expect(forwards[1]).toMatch(new RegExp(`^guestfwd=tcp:10\\.0\\.2\\.101:80-cmd:\/usr\/bin\/nc -N 127\\.0\\.0\\.1 ${c.modelPort}$`));
  });

  it('returns free pages through the balloon and runs headless on KVM', () => {
    const args = qemuArgs(base);
    expect(args.join(' ')).toContain('-device virtio-balloon-pci,free-page-reporting=on');
    expect(args).toEqual(expect.arrayContaining(['-enable-kvm', '-nographic']));
    expect(args.join(' ')).toContain('-cpu host');
    expect(args.join(' ')).toContain('-monitor none');
  });

  it('gives the VM 15 GiB and 8 CPUs by default', () => {
    expect(qemuArgs(base).join(' ')).toContain('-m 15360 -smp 8');
  });

  it('attaches the disk and the seed ISO', () => {
    const joined = qemuArgs(base).join(' ');
    expect(joined).toContain('file=/state/vm.qcow2,if=virtio,format=qcow2');
    expect(joined).toContain('file=/state/seed.iso,if=virtio,format=raw,readonly=on');
  });

  it('doubles commas in paths so they cannot add drive options', () => {
    const joined = qemuArgs({ ...base, disk: '/x,snapshot=on/vm.qcow2' }).join(' ');
    expect(joined).toContain('file=/x,,snapshot=on/vm.qcow2,if=virtio');
  });

  it.each([0, -1, 65536, 1.5, Number.NaN])('refuses port %s', (port) => {
    expect(() => qemuArgs({ ...base, sshPort: port })).toThrow(/port/);
    expect(() => qemuArgs({ ...base, boxPorts: [{ host: port, guest: 80 }] })).toThrow(/port/);
    expect(() => qemuArgs({ ...base, egressPort: port })).toThrow(/port/);
  });
});
