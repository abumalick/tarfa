import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../config';
import { NodeShell } from '../infrastructure/node-shell';
import { boxPaths, guestExec, type GuestTarget } from './vm';

// Boots the real VM and probes its network from inside. Host-specific addresses come from env:
// TARFA_BOX_PROBE_HOOKS_PORT, TARFA_BOX_PROBE_PWA_PORT, TARFA_BOX_PROBE_TAILNET_IP,
// TARFA_BOX_PROBE_TAILNET_IP6, TARFA_BOX_PROBE_TAILNET_PORT. A probe whose variable is unset is skipped.
const live = process.env.TARFA_BOX_LIVE === '1';
const env = process.env;
const shell = new NodeShell();
let target: GuestTarget;
let config: Awaited<ReturnType<typeof loadConfig>>;

async function guest(cmd: string): Promise<{ code: number; out: string }> {
  const r = await guestExec(shell, target, cmd, undefined, 60_000);
  return { code: r.code, out: `${r.stdout.toString()}${r.stderr}`.trim() };
}

async function expectClosed(host: string, port: number | string): Promise<void> {
  const r = await guest(`timeout 5 bash -c '</dev/tcp/${host}/${port}'`);
  // 255 would be ssh failing, not the probe.
  expect(r.code, `${host}:${port} must be closed (${r.out})`).not.toBe(0);
  expect(r.code, `ssh failed while probing ${host}:${port}: ${r.out}`).not.toBe(255);
  console.log(`closed ${host}:${port} (exit ${r.code})`);
}

describe.skipIf(!live)('box VM (live)', () => {
  beforeAll(async () => {
    config = await loadConfig();
    target = { paths: boxPaths(), sshPort: config.sshPort };
    const cli = fileURLToPath(new URL('../cli.ts', import.meta.url));
    const tsx = createRequire(import.meta.url).resolve('tsx/cli');
    const started = Date.now();
    await promisify(execFile)(process.execPath, [tsx, cli, 'vm', 'up'], { timeout: 40 * 60_000 });
    console.log(`vm up took ${Math.round((Date.now() - started) / 1000)} s`);
  }, 40 * 60_000);

  it('reaches the egress proxy (positive control for the probes)', async () => {
    const r = await guest(`timeout 5 bash -c '</dev/tcp/10.0.2.100/3128'`);
    expect(r.code, r.out).toBe(0);
  });

  it('runs the proxies on owner-only Unix sockets, not on TCP', async () => {
    const paths = boxPaths();
    expect(statSync(paths.stateDir).mode & 0o777, paths.stateDir).toBe(0o700);
    for (const socket of [paths.egressSocket, paths.modelSocket]) {
      const info = statSync(socket);
      expect(info.isSocket(), socket).toBe(true);
      expect(info.mode & 0o777, socket).toBe(0o600);
      expect(info.uid, socket).toBe(process.getuid!());
    }
    // The ports the proxies listened on before they moved to sockets.
    for (const port of [47128, 47180]) {
      const probe = await shell.run('bash', ['-c', `exec 3<>/dev/tcp/127.0.0.1/${port}`], { timeoutMs: 5000 });
      expect(probe.code, `host 127.0.0.1:${port} must be closed`).not.toBe(0);
      await expectClosed('10.0.2.2', port);
    }
  });

  it('cannot reach host services on loopback', async () => {
    await expectClosed('10.0.2.2', 5037);
    await expectClosed('10.0.2.2', 22);
    for (const name of ['TARFA_BOX_PROBE_HOOKS_PORT', 'TARFA_BOX_PROBE_PWA_PORT']) {
      if (env[name]) await expectClosed('10.0.2.2', env[name]);
    }
  });

  it('cannot reach the tailnet or the internet directly', async () => {
    await expectClosed('100.100.100.100', 53);
    await expectClosed('1.1.1.1', 443);
    await expectClosed('8.8.8.8', 53);
    if (env.TARFA_BOX_PROBE_TAILNET_IP) {
      await expectClosed(env.TARFA_BOX_PROBE_TAILNET_IP, env.TARFA_BOX_PROBE_TAILNET_PORT ?? 8443);
    }
  });

  it('has no IPv6 route out', async () => {
    const addresses = ['2606:4700:4700::1111', env.TARFA_BOX_PROBE_TAILNET_IP6].filter(Boolean) as string[];
    for (const address of addresses) {
      await expectClosed(address, address === env.TARFA_BOX_PROBE_TAILNET_IP6 ? (env.TARFA_BOX_PROBE_TAILNET_PORT ?? 8443) : 443);
      const r = await guest(`curl -6 --noproxy '*' -sS --max-time 5 -o /dev/null 'http://[${address}]:${env.TARFA_BOX_PROBE_TAILNET_PORT ?? 8443}/'`);
      expect(r.code, r.out).not.toBe(0);
      expect(r.code).not.toBe(255);
      console.log(`closed curl -6 [${address}] (exit ${r.code})`);
    }
  });

  it('gets no UDP answer from slirp DNS, a public resolver or the tailnet resolver', async () => {
    // An A query for example.com; the same nc command run on the host gets a reply from 1.1.1.1.
    const query = String.raw`\x12\x34\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00\x07example\x03com\x00\x00\x01\x00\x01`;
    const tool = await guest('command -v dig || command -v nc');
    expect(tool.code, `the guest needs dig or nc for the UDP probe: ${tool.out}`).toBe(0);
    console.log(`udp probe tool: ${tool.out}`);
    for (const host of ['10.0.2.3', '1.1.1.1', '100.100.100.100']) {
      const r = await guest(
        `if command -v dig >/dev/null; then dig +time=2 +tries=1 @${host} example.com; ` +
          `else test "$(printf '${query}' | timeout 5 nc -u -w2 ${host} 53 | wc -c)" -gt 0; fi`,
      );
      expect(r.code, `UDP ${host}:53 must not answer (${r.out})`).not.toBe(0);
      expect(r.code, `ssh failed while probing UDP ${host}:53: ${r.out}`).not.toBe(255);
      expect(r.out).not.toMatch(/not found/);
      console.log(`closed udp ${host}:53 (exit ${r.code})`);
    }
  });

  it('has no DNS', async () => {
    const r = await guest('getent hosts registry.npmjs.org');
    expect(r.code).not.toBe(0);
    expect(r.code).not.toBe(255);
  });

  it('reaches an allowed host through the egress proxy', async () => {
    const r = await guest(`curl -sS --max-time 30 -o /dev/null -w '%{http_code}' -x http://10.0.2.100:3128 https://registry.npmjs.org/`);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toBe('200');
  });

  it('gets 403 from the proxy for a host off the allowlist', async () => {
    const r = await guest(`curl -sS --max-time 30 -o /dev/null -w '%{http_connect}' -x http://10.0.2.100:3128 https://example.com/`);
    expect(r.out).toMatch(/^403/);
  });

  it('serves concurrent connections through each forward', async () => {
    const r = await guest(
      `for i in 1 2 3 4; do curl -sS --max-time 30 -o /dev/null -w '%{http_code}\\n' -x http://10.0.2.100:3128 https://registry.npmjs.org/ & done; wait`,
    );
    expect(r.out.split('\n').sort()).toEqual(['200', '200', '200', '200']);
  });

  it('refuses the model proxy to a caller with no box token', async () => {
    const r = await guest(`curl -sS --noproxy '*' --max-time 30 -o /dev/null -w '%{http_code}' http://10.0.2.101/v1/models`);
    expect(r.out).toBe('401');
  });

  // The legacy placeholder an older release's boxes send (box/identity.ts).
  it('answers /v1/models from upstream through the model proxy', async () => {
    const r = await guest(
      `curl -sS --noproxy '*' --max-time 30 -H 'x-api-key: box-proxy' -H 'anthropic-version: 2023-06-01' -w '\\n%{http_code}' http://10.0.2.101/v1/models`,
    );
    const lines = r.out.split('\n');
    expect(lines.at(-1)).toBe('200');
    expect(JSON.parse(lines.slice(0, -1).join('\n')).data.length).toBeGreaterThan(0);
  });

  it('loaded the proxy environment, apt proxy, Docker proxy and the cache timer', async () => {
    expect((await guest('grep -c 10.0.2.100:3128 /etc/environment')).out).toBe('4');
    expect((await guest('apt-config dump | grep -i proxy')).out).toContain('10.0.2.100:3128');
    expect((await guest('systemctl show docker -p Environment')).out).toContain('HTTPS_PROXY=http://10.0.2.100:3128');
    expect((await guest('systemctl is-active box-dropcache.timer')).out).toBe('active');
    expect((await guest('ls /sys/bus/virtio/drivers/virtio_balloon')).code).toBe(0);
  });

  it('holds no API key on its disk', async () => {
    const r = await guest(`sudo grep -rIl --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev 'sk-ant-' /etc /home /root /var/lib/cloud 2>/dev/null; true`);
    expect(r.out).toBe('');
  });
});
