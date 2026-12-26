import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { saveBoxRole } from '@tarfa/box/role';
import { FileGrantRequestLog, HostBoxGrants, RUN_STDIN_PREVIEW_CHARS } from './box-grants';

describe('HostBoxGrants', () => {
  let root: string;
  let grants: HostBoxGrants;
  const paths = () => ({ boxRolesDir: join(root, 'box-roles'), grantsDir: join(root, 'grants'), grantLogDir: join(root, 'grant-log') });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'tarfa-box-grants-'));
    await mkdir(join(root, 'roles', 'web-dev'), { recursive: true });
    const grant = { label: 'Read the production database', ssh: 'reader@db.example.com', key: 'reader-key', knownHosts: 'known_hosts', verbs: ['sql'], maxMinutes: 60 };
    await writeFile(join(root, 'roles', 'web-dev', 'role.json'), JSON.stringify({ grants: { 'prod-read': grant } }));
    grants = new HostBoxGrants(() => undefined, join(root, 'roles'), paths());
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("offers the box role's grants, with only what the phone shows", async () => {
    await saveBoxRole(paths().boxRolesDir, 'feat-1', 'web-dev');
    expect(grants.offers('feat-1')).toEqual({ role: 'web-dev', grants: { 'prod-read': { label: 'Read the production database', maxMinutes: 60, use: 'ssh reader@db.example.com sql <args>' } } });
    expect(grants.offers('feat-2')).toEqual({ grants: {} });
  });

  it('says until when a grant it offers is live, and not once it has expired', async () => {
    await saveBoxRole(paths().boxRolesDir, 'feat-1', 'web-dev');
    const expires = await grants.give('feat-1', 'prod-read', 15);
    expect(grants.offers('feat-1').grants['prod-read']!.until).toBe(expires.toISOString());
    await writeFile(join(paths().grantsDir, 'feat-1', 'prod-read'), new Date(Date.now() - 1000).toISOString());
    expect(grants.offers('feat-1').grants['prod-read']!.until).toBeUndefined();
  });

  it('names each verb of a grant that takes several, with nothing a shell would read as a pipe', async () => {
    const grant = { label: 'Read', ssh: 'reader@db.example.com', key: 'reader-key', knownHosts: 'known_hosts', verbs: ['sql', 'tables'], maxMinutes: 60 };
    await writeFile(join(root, 'roles', 'web-dev', 'role.json'), JSON.stringify({ grants: { 'prod-read': grant } }));
    await saveBoxRole(paths().boxRolesDir, 'feat-1', 'web-dev');
    expect(grants.offers('feat-1').grants['prod-read']!.use).toBe('ssh reader@db.example.com <verb> <args>, <verb> one of sql, tables');
  });

  it('gives the box the grant, on file where the proxy reads it', async () => {
    await saveBoxRole(paths().boxRolesDir, 'feat-1', 'web-dev');
    const expires = await grants.give('feat-1', 'prod-read', 15);
    expect(expires.getTime() - Date.now()).toBeGreaterThan(14 * 60_000);
    expect(await readdir(join(paths().grantsDir, 'feat-1'))).toEqual(['prod-read']);
  });

  it('reads the runs of a box from its grant log, each start with its end', async () => {
    await mkdir(paths().grantLogDir);
    const lines = [
      { event: 'start', time: '2026-12-25T10:00:00.000Z', box: 'feat-1', grant: 'prod-read', command: ['sql'], stdin: 'select 1\n', stdinTruncated: false },
      { event: 'done', time: '2026-12-25T10:00:01.000Z', box: 'feat-1', grant: 'prod-read', code: 0 },
      'not json',
      { event: 'start', time: '2026-12-25T10:05:00.000Z', box: 'feat-1', grant: 'prod-read', command: ['tables'] },
    ];
    await writeFile(join(paths().grantLogDir, 'feat-1.jsonl'), lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
    expect(grants.runs('feat-1')).toEqual([
      { at: '2026-12-25T10:00:00.000Z', grant: 'prod-read', command: ['sql'], stdin: 'select 1\n', code: 0 },
      { at: '2026-12-25T10:05:00.000Z', grant: 'prod-read', command: ['tables'] },
    ]);
    expect(grants.runs('feat-2')).toEqual([]);
  });

  it('sends only a preview of a long input', async () => {
    await mkdir(paths().grantLogDir);
    const stdin = 'x'.repeat(1 << 20);
    await writeFile(join(paths().grantLogDir, 'feat-1.jsonl'), `${JSON.stringify({ event: 'start', time: 't', box: 'feat-1', grant: 'g', command: ['sql'], stdin })}\n`);
    expect(grants.runs('feat-1')[0]!.stdin).toBe(`${'x'.repeat(RUN_STDIN_PREVIEW_CHARS)}…`);
  });
});

describe('FileGrantRequestLog', () => {
  it('keeps each box its own file, and reads back every record', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tarfa-grant-requests-'));
    try {
      const log = new FileGrantRequestLog(join(root, 'grant-requests'));
      expect(log.read()).toEqual([]);
      const asked = { event: 'asked' as const, id: 'g1', workspaceId: 'feat-1', role: 'web-dev', grant: 'prod-read', label: 'Read', minutes: 5, reason: 'x', askedAt: '2026-12-25T10:00:00.000Z' };
      log.append('feat-1', asked);
      log.append('feat-2', { ...asked, id: 'g2' });
      log.append('feat-1', { event: 'decided', id: 'g1', at: '2026-12-25T10:01:00.000Z', outcome: 'denied' });
      log.append('feat-1', { event: 'closed', workspaceId: 'feat-1', at: '2026-12-25T10:02:00.000Z' });
      await writeFile(join(root, 'grant-requests', 'feat-2.jsonl'), `{broken\n${JSON.stringify({ event: 'asked', id: 'g9' })}\n`, { flag: 'a' });
      expect(log.read().map(({ box, record }) => `${box}:${"id" in record ? record.id : record.workspaceId}:${record.event}`).sort()).toEqual(['feat-1:feat-1:closed', 'feat-1:g1:asked', 'feat-1:g1:decided', 'feat-2:g2:asked']);
      expect(() => log.append('../x', asked)).toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
