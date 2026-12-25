import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GrantRefused, type GrantRequest, type GrantResult } from '../grant/grant';
import { startEgressProxy, type EgressEvent, type EgressProxy } from './proxy';

const SHIM = fileURLToPath(new URL('../../image/grant-ssh.cjs', import.meta.url));
const BOX = 'feat-1.' + 'a'.repeat(64);

// The box's own ssh, the image's shim, through the real egress proxy, to a runner that stands in
// for the host's ssh.
describe('grant endpoint, through the box ssh shim', () => {
  let dir: string;
  let proxy: EgressProxy;
  let bridge: Server;
  let port: number;
  let asked: { box: string; request: GrantRequest }[];
  let events: EgressEvent[];
  let runner: (box: string, request: GrantRequest) => Promise<GrantResult>;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'grant-endpoint-'));
    asked = [];
    events = [];
    runner = async () => ({ code: 3, stdout: Buffer.from('id | name\n1 | acme\n'), stderr: Buffer.from('2 rows\n'), truncated: false });
    proxy = await startEgressProxy({
      socketPath: join(dir, 'egress.sock'),
      list: () => [],
      log: (e) => events.push(e),
      identify: async (token) => (token === BOX ? 'feat-1' : undefined),
      resolve: async () => {
        throw new Error('the grant host is never looked up');
      },
      grant: (box, request) => {
        asked.push({ box, request });
        return runner(box, request);
      },
    });
    bridge = createServer((client) => client.pipe(connect(proxy.socketPath)).pipe(client));
    await new Promise<void>((resolve) => bridge.listen(0, '127.0.0.1', resolve));
    port = (bridge.address() as AddressInfo).port;
  });

  afterEach(async () => {
    bridge.close();
    await proxy.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const ssh = (args: string[], stdin: string, token: string | null = BOX) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const auth = token === null ? '' : `box:${token}@`;
      const child = spawn(process.execPath, [SHIM, ...args], { env: { PATH: process.env.PATH, HTTP_PROXY: `http://${auth}127.0.0.1:${port}` } });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => (stdout += c));
      child.stderr.on('data', (c) => (stderr += c));
      child.on('close', (code) => resolve({ code, stdout, stderr }));
      child.stdin.end(stdin);
    });

  it("sends the box's argv and stdin to the runner, and hands back its output and exit code", async () => {
    const result = await ssh(['-i', '/home/agent/.ssh/id', 'reader@db.example.com', 'sql'], 'select 1;\n');
    expect(result).toEqual({ code: 3, stdout: 'id | name\n1 | acme\n', stderr: '2 rows\n' });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.box).toBe('feat-1');
    expect(asked[0]!.request.argv).toEqual(['-i', '/home/agent/.ssh/id', 'reader@db.example.com', 'sql']);
    expect(asked[0]!.request.stdin.toString()).toBe('select 1;\n');
    expect(events).toEqual([{ host: 'grant.tarfa-box.internal', port: 80, allowed: true, box: 'feat-1' }]);
  });

  it("tells the box why a grant was refused, and exits 255 as ssh does when nothing ran", async () => {
    runner = async () => {
      throw new GrantRefused('grant prod-read is not granted now: ask for it');
    };
    expect(await ssh(['reader@db.example.com', 'sql'], '')).toEqual({ code: 255, stdout: '', stderr: 'ssh (tarfa box): grant prod-read is not granted now: ask for it\n' });
  });

  it('runs nothing for a box with no identity, and refuses unknown credentials', async () => {
    const anonymous = await ssh(['reader@db.example.com', 'sql'], '', null);
    expect(anonymous.code).toBe(255);
    expect(anonymous.stderr).toContain('grants need a box identity');
    const wrong = await ssh(['reader@db.example.com', 'sql'], '', 'feat-1.' + 'b'.repeat(64));
    expect(wrong.code).toBe(255);
    expect(asked).toEqual([]);
  });

  it('makes the box ssh fail when the output was cut, whatever the remote exit code', async () => {
    runner = async () => ({ code: 0, stdout: Buffer.from('partial'), stderr: Buffer.alloc(0), truncated: true });
    const result = await ssh(['reader@db.example.com', 'sql'], '');
    expect(result.code).toBe(255);
    expect(result.stdout).toBe('partial');
    expect(result.stderr).toContain("cut at the host's limit");
  });

  it('sends no stdin with -n, and does not wait for it', async () => {
    const child = spawn(process.execPath, [SHIM, '-n', 'reader@db.example.com', 'sql'], { env: { PATH: process.env.PATH, HTTP_PROXY: `http://box:${BOX}@127.0.0.1:${port}` } });
    const code = await new Promise((resolve) => child.on('close', resolve));
    expect(code).toBe(3);
    expect(asked[0]!.request.stdin.length).toBe(0);
    child.stdin.destroy();
  });

  it('answers 413 to a request past the size limit, and 400 to anything but POST /run', async () => {
    const send = (method: string, path: string, headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port, method, path, headers: { host: 'grant.tarfa-box.internal', 'proxy-authorization': `Basic ${Buffer.from(`box:${BOX}`).toString('base64')}`, ...headers } }, (res) => {
          res.resume();
          resolve(res.statusCode!);
        });
        req.on('error', reject);
        req.end();
      });
    expect(await send('POST', 'http://grant.tarfa-box.internal/run', { 'content-length': String(17 * 1024 * 1024) }).catch(() => 413)).toBe(413);
    expect(await send('GET', 'http://grant.tarfa-box.internal/run', {})).toBe(400);
    expect(await send('POST', 'http://grant.tarfa-box.internal/other', {})).toBe(400);
    expect(asked).toEqual([]);
  });

  it('answers 500, not the runner error, when the runner fails', async () => {
    runner = async () => {
      throw new Error('/home/user/.config/secret path in a message');
    };
    const result = await ssh(['reader@db.example.com', 'sql'], '');
    expect(result.code).toBe(255);
    expect(result.stderr).not.toContain('secret path');
  });
});
