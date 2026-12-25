import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { saveBoxRole } from '@tarfa/box/role';
import { HostBoxGrants } from './box-grants';

describe('HostBoxGrants', () => {
  let root: string;
  let grants: HostBoxGrants;
  const paths = () => ({ boxRolesDir: join(root, 'box-roles'), grantsDir: join(root, 'grants') });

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
    expect(grants.offers('feat-1')).toEqual({ role: 'web-dev', grants: { 'prod-read': { label: 'Read the production database', maxMinutes: 60 } } });
    expect(grants.offers('feat-2')).toEqual({ grants: {} });
  });

  it('gives the box the grant, on file where the proxy reads it', async () => {
    await saveBoxRole(paths().boxRolesDir, 'feat-1', 'web-dev');
    const expires = await grants.give('feat-1', 'prod-read', 15);
    expect(expires.getTime() - Date.now()).toBeGreaterThan(14 * 60_000);
    expect(await readdir(join(paths().grantsDir, 'feat-1'))).toEqual(['prod-read']);
  });
});
