import { BlockList, isIP } from 'node:net';

const ALLOWED_PORTS = new Set([80, 443]);
const HOSTNAME = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;

function normalizeHost(host: string): string {
  const lower = host.toLowerCase();
  return lower.endsWith('.') ? lower.slice(0, -1) : lower;
}

export function isAllowed(host: string, port: number, list: readonly string[]): boolean {
  if (!ALLOWED_PORTS.has(port)) return false;
  const name = normalizeHost(host);
  if (!HOSTNAME.test(name) || isIP(name) !== 0) return false;
  if (name === 'localhost' || name.endsWith('.localhost')) return false;
  return list.some((raw) => {
    const entry = normalizeHost(raw.trim());
    if (entry.startsWith('*.')) return name.endsWith(entry.slice(1));
    return name === entry;
  });
}

const internal = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  internal.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  internal.addSubnet(network, prefix, 'ipv6');
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  return !internal.check(address, family === 4 ? 'ipv4' : 'ipv6');
}
