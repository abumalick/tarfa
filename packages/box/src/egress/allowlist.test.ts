import { describe, expect, it } from 'vitest';
import { isAllowed, isPublicAddress } from './allowlist';
import { DEFAULT_ALLOWLIST } from './default-allowlist';

const L = DEFAULT_ALLOWLIST;

describe('isAllowed', () => {
  it('allows an exact entry on 443', () => {
    expect(isAllowed('registry.npmjs.org', 443, L)).toBe(true);
  });

  it('lower-cases the host and strips one trailing dot', () => {
    expect(isAllowed('REGISTRY.npmjs.org.', 443, L)).toBe(true);
    expect(isAllowed('registry.npmjs.org..', 443, L)).toBe(false);
  });

  it('matches a wildcard entry on subdomains only', () => {
    expect(isAllowed('x.docker.io', 443, ['*.docker.io'])).toBe(true);
    expect(isAllowed('docker.io', 443, ['*.docker.io'])).toBe(false);
    expect(isAllowed('xdocker.io', 443, ['*.docker.io'])).toBe(false);
  });

  it('does not match a suffix that only looks like an entry', () => {
    expect(isAllowed('npmjs.org.evil.com', 443, L)).toBe(false);
    expect(isAllowed('evilregistry.npmjs.org', 443, ['registry.npmjs.org'])).toBe(false);
  });

  it('allows ports 443 and 80 only', () => {
    expect(isAllowed('registry.npmjs.org', 22, L)).toBe(false);
    expect(isAllowed('archive.ubuntu.com', 80, L)).toBe(true);
    expect(isAllowed('registry.npmjs.org', 8443, L)).toBe(false);
  });

  it('never allows IP literals or localhost, even when listed', () => {
    expect(isAllowed('127.0.0.1', 443, ['127.0.0.1'])).toBe(false);
    expect(isAllowed('[::1]', 443, L)).toBe(false);
    expect(isAllowed('::1', 443, ['::1'])).toBe(false);
    expect(isAllowed('[::1]', 443, ['[::1]'])).toBe(false);
    expect(isAllowed('localhost', 80, ['localhost'])).toBe(false);
    expect(isAllowed('a.localhost', 80, ['*.localhost'])).toBe(false);
  });

  it('refuses hosts with characters outside a hostname', () => {
    expect(isAllowed('registry.npmjs.org/x', 443, ['registry.npmjs.org/x'])).toBe(false);
    expect(isAllowed('a b', 443, ['a b'])).toBe(false);
    expect(isAllowed('', 443, [''])).toBe(false);
  });

  it('includes the agreed default entries', () => {
    for (const host of [
      'archive.ubuntu.com',
      'security.ubuntu.com',
      'fr.archive.ubuntu.com',
      'ports.ubuntu.com',
      'pypi.org',
      'files.pythonhosted.org',
      'registry-1.docker.io',
      'auth.docker.io',
      'production.cloudflare.docker.com',
      'ghcr.io',
      'pkg-containers.githubusercontent.com',
      'storage.googleapis.com',
      'claude.ai',
      'downloads.claude.ai',
      'cdn.playwright.dev',
      'playwright.download.prss.microsoft.com',
    ]) {
      expect(isAllowed(host, 443, L), host).toBe(true);
    }
  });
});

describe('isPublicAddress', () => {
  it.each([
    '127.0.0.1',
    '127.5.6.7',
    '0.0.0.0',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '100.64.0.1',
    '100.100.100.100',
    '169.254.169.254',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '::ffff:7f00:1',
    'not-an-ip',
  ])('refuses %s', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(['1.1.1.1', '93.184.216.34', '172.32.0.1', '100.128.0.1', '2606:4700::1111', '::ffff:1.1.1.1'])(
    'accepts %s',
    (address) => {
      expect(isPublicAddress(address)).toBe(true);
    },
  );
});
