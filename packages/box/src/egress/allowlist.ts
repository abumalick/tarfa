import { BlockList, isIP } from 'node:net';

const ALLOWED_PORTS = new Set([80, 443]);
const HOSTNAME = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;
// WHATWG URL parsing reads a name whose last label is numeric as an IPv4 address (inet_aton
// forms such as 2130706433, 0x7f.1 or 017700000001), so such a name is never a hostname.
export const NUMERIC_LAST_LABEL = /(^|\.)(\d+|0x[0-9a-f]*)$/;

function normalizeHost(host: string): string {
  const lower = host.toLowerCase();
  return lower.endsWith('.') ? lower.slice(0, -1) : lower;
}

export function isAllowed(host: string, port: number, list: readonly string[]): boolean {
  if (!ALLOWED_PORTS.has(port)) return false;
  const name = normalizeHost(host);
  if (!HOSTNAME.test(name) || NUMERIC_LAST_LABEL.test(name) || isIP(name) !== 0) return false;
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
  ['::', 96],
  ['::ffff:0:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  internal.addSubnet(network, prefix, 'ipv6');
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  return !internal.check(address, family === 4 ? 'ipv4' : 'ipv6');
}
