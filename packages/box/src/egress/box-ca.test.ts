import { X509Certificate } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { connect, createServer } from 'node:tls';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureBoxCa } from './box-ca';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'box-ca-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('ensureBoxCa', () => {
  it('makes a CA once, its key private, and reuses it', () => {
    const dir = join(root, 'box-ca');
    const first = ensureBoxCa(dir);
    expect(statSync(join(dir, 'ca.key')).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const ca = new X509Certificate(first.cert);
    expect(ca.ca).toBe(true);
    expect(ensureBoxCa(dir).cert).toBe(first.cert);
  });

  it('signs a certificate for exactly the host asked, which the CA verifies', () => {
    const ca = ensureBoxCa(join(root, 'box-ca'));
    const leaf = ca.leaf('api.github.com');
    const cert = new X509Certificate(leaf.cert);
    expect(cert.checkHost('api.github.com')).toBe('api.github.com');
    expect(cert.checkHost('github.com')).toBeUndefined();
    expect(cert.ca).toBe(false);
    expect(cert.verify(new X509Certificate(ca.cert).publicKey)).toBe(true);
    expect(ca.leaf('api.github.com')).toBe(leaf);
  });

  it('cannot vouch for a name outside github.com, whatever it signs', async () => {
    const ca = ensureBoxCa(join(root, 'box-ca'));
    const verifies = (host: string) =>
      new Promise<boolean>((resolve) => {
        const server = createServer(ca.leaf(host), (s) => s.end());
        server.listen(0, '127.0.0.1', () => {
          const port = (server.address() as AddressInfo).port;
          const client = connect({ host: '127.0.0.1', port, servername: host, ca: ca.cert }, () => {
            client.destroy();
            server.close();
            resolve(true);
          });
          client.on('error', () => {
            server.close();
            resolve(false);
          });
        });
      });
    expect(await verifies('api.github.com')).toBe(true);
    expect(await verifies('example.com')).toBe(false);
    expect(await verifies('github.com.example.com')).toBe(false);
  });

  it('refuses a name that is not a host', () => {
    const ca = ensureBoxCa(join(root, 'box-ca'));
    for (const host of ['*.github.com', 'github', 'a/b', 'x\nDNS:evil.com']) expect(() => ca.leaf(host)).toThrow('not a host name');
  });
});
