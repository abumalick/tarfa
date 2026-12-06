export interface VmConfig {
  disk: string;
  seedIso: string;
  memMiB: number;
  cpus: number;
  sshPort: number;
  boxPorts: readonly { host: number; guest: number }[];
  egressPort: number;
  modelPort: number;
}

export const DEFAULT_VM_RESOURCES = { memMiB: 15360, cpus: 8 } as const;

export const EGRESS_GUEST_ADDRESS = '10.0.2.100:3128';
export const MODEL_GUEST_ADDRESS = '10.0.2.101:80';
export const NC_PATH = '/usr/bin/nc';

function port(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`${name}: invalid port ${value}`);
  return value;
}

function positive(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}

// A `tcp:` guestfwd target is one chardev connection opened at startup and shared by every guest
// connection, so the second request hangs. `cmd:` spawns a dialer per guest connection; -N passes the
// guest's half-close on to the proxy.
function hostDial(hostPort: number): string {
  return `cmd:${NC_PATH} -N 127.0.0.1 ${hostPort}`;
}

// QEMU splits option strings on commas; a doubled comma is a literal one.
function optionValue(path: string): string {
  return path.replaceAll(',', ',,');
}

export function qemuArgs(c: VmConfig): string[] {
  const forwards = [
    `hostfwd=tcp:127.0.0.1:${port(c.sshPort, 'sshPort')}-:22`,
    ...c.boxPorts.map(
      (p) => `hostfwd=tcp:127.0.0.1:${port(p.host, 'boxPorts.host')}-:${port(p.guest, 'boxPorts.guest')}`,
    ),
    `guestfwd=tcp:${EGRESS_GUEST_ADDRESS}-${hostDial(port(c.egressPort, 'egressPort'))}`,
    `guestfwd=tcp:${MODEL_GUEST_ADDRESS}-${hostDial(port(c.modelPort, 'modelPort'))}`,
  ];
  return [
    '-enable-kvm',
    '-cpu', 'host',
    '-m', String(positive(c.memMiB, 'memMiB')),
    '-smp', String(positive(c.cpus, 'cpus')),
    '-nographic',
    '-monitor', 'none',
    '-drive', `file=${optionValue(c.disk)},if=virtio,format=qcow2`,
    '-drive', `file=${optionValue(c.seedIso)},if=virtio,format=raw,readonly=on`,
    '-netdev', ['user', 'id=n0', 'ipv6=off', 'restrict=on', ...forwards].join(','),
    '-device', 'virtio-net-pci,netdev=n0',
    '-device', 'virtio-balloon-pci,free-page-reporting=on',
  ];
}
