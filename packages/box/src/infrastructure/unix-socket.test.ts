import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listenOnUnixSocket } from './unix-socket';

function get(socketPath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    request({ socketPath, path: '/' }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    })
      .on('error', reject)
      .end();
  });
}

describe('listenOnUnixSocket', () => {
  let root: string;
  const servers: Server[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'box-sock-'));
  });

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
    rmSync(root, { recursive: true, force: true });
  });

  function httpServer(): Server {
    const server = createServer((_req, res) => res.writeHead(204).end());
    servers.push(server);
    return server;
  }

  it('creates a 0700 directory and a 0600 socket that answers', async () => {
    const path = join(root, 'state', 'p.sock');
    await listenOnUnixSocket(httpServer(), path);
    expect(statSync(join(root, 'state')).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(await get(path)).toBe(204);
  });

  it('replaces a stale socket left by a killed run', async () => {
    const path = join(root, 'p.sock');
    const killed = spawnSync(process.execPath, ['-e', 'require("net").createServer().listen(process.argv[1], () => process.kill(process.pid, "SIGKILL"))', path]);
    expect(killed.signal).toBe('SIGKILL');
    expect(statSync(path).isSocket()).toBe(true);
    await listenOnUnixSocket(httpServer(), path);
    expect(await get(path)).toBe(204);
  });

  it('refuses a socket another process listens on, and a path that is not a socket', async () => {
    const live = join(root, 'live.sock');
    await listenOnUnixSocket(httpServer(), live);
    await expect(listenOnUnixSocket(httpServer(), live)).rejects.toThrow('another process is already listening');
    expect(await get(live)).toBe(204);
    const file = join(root, 'file.sock');
    writeFileSync(file, '');
    await expect(listenOnUnixSocket(httpServer(), file)).rejects.toThrow('exists and is not a socket');
  });
});
