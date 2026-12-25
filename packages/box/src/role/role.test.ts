import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { liveGrants } from '../grant/grant';
import { boxRole, forgetBoxRole, giveGrant, githubAuthorization, grantsOfBox, loadRole, requireBoxRole, roleAllowOf, roleSecretOf, saveBoxRole } from './role';

let root: string;
let roles: string;
let records: string;

const writeRole = async (name: string, json: unknown) => {
  await mkdir(join(roles, name), { recursive: true });
  await writeFile(join(roles, name, 'role.json'), typeof json === 'string' ? json : JSON.stringify(json));
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'box-role-'));
  roles = join(root, 'roles');
  records = join(root, 'state', 'box-roles');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('loadRole', () => {
  it('reads a role and its egress hosts', async () => {
    await writeRole('web-dev', { allow: ['example.com', '*.example.org', 'API.Example.net'] });
    expect(loadRole('web-dev', roles)).toEqual({ name: 'web-dev', allow: ['example.com', '*.example.org', 'api.example.net'], grants: {} });
  });

  it('takes a role without hosts', async () => {
    await writeRole('plain', {});
    expect(loadRole('plain', roles)).toEqual({ name: 'plain', allow: [], grants: {} });
  });

  it('names a missing role', () => {
    expect(() => loadRole('nope', roles)).toThrow('no role "nope"');
  });

  it.each([
    [{ allow: 'example.com' }, 'allow must be a list'],
    [{ allow: ['http://example.com'] }, 'not a host'],
    [{ allow: ['example.com:8080'] }, 'not a host'],
    [{ allow: ['*'] }, 'not a host'],
    [{ allow: ['*.com.'] }, 'not a host'],
    [{ allow: ['*.com'] }, 'not a host'],
    [{ allow: ['*.*.example.com'] }, 'not a host'],
    [{ allow: ['10.0.0.1'] }, 'not a host'],
    [{ allow: [''] }, 'not a host'],
    [{ allow: ['a b'] }, 'not a host'],
    ['[1]', 'not a JSON object'],
  ])('refuses %j', async (json, error) => {
    await writeRole('bad', json);
    expect(() => loadRole('bad', roles)).toThrow(error);
  });

  it('refuses a role name no box could carry', () => {
    expect(() => loadRole('../x', roles)).toThrow('invalid');
  });
});

describe('grants of a role', () => {
  const GRANT = { label: 'Read the production database', ssh: 'reader@db.example.com', key: 'reader-key', knownHosts: 'known_hosts', verbs: ['sql'], maxMinutes: 60 };
  const dirs = () => ({ rolesDir: roles, recordsDir: records, grantsDir: join(root, 'state', 'grants') });

  it('reads grants from role.json, with their files in the role dir', async () => {
    await writeRole('web-dev', { grants: { 'prod-read': GRANT } });
    expect(loadRole('web-dev', roles).grants['prod-read']).toMatchObject({ key: join(roles, 'web-dev', 'reader-key'), maxMinutes: 60 });
  });

  it('gives a grant the box role offers, for its maxMinutes unless asked for less', async () => {
    await writeRole('web-dev', { grants: { 'prod-read': GRANT } });
    await saveBoxRole(records, 'feat-1', 'web-dev');
    const now = new Date('2026-12-25T10:00:00Z');
    expect((await giveGrant(dirs(), 'feat-1', 'prod-read', undefined, now)).expires).toEqual(new Date('2026-12-25T11:00:00Z'));
    await giveGrant(dirs(), 'feat-1', 'prod-read', 15, now);
    expect(await liveGrants(dirs().grantsDir, 'feat-1', now)).toEqual([{ name: 'prod-read', expires: new Date('2026-12-25T10:15:00Z') }]);
  });

  it('refuses a grant the role does not offer, a box with no role, and a length past maxMinutes', async () => {
    await writeRole('web-dev', { grants: { 'prod-read': GRANT } });
    await saveBoxRole(records, 'feat-1', 'web-dev');
    const now = new Date('2026-12-25T10:00:00Z');
    await expect(giveGrant(dirs(), 'feat-1', 'other', undefined, now)).rejects.toThrow('offers no grant "other"');
    await expect(giveGrant(dirs(), 'feat-2', 'prod-read', undefined, now)).rejects.toThrow('offers no grant');
    await expect(giveGrant(dirs(), 'feat-1', 'prod-read', 61, now)).rejects.toThrow('1 to 60 minutes');
    await expect(giveGrant(dirs(), 'feat-1', 'prod-read', 0, now)).rejects.toThrow('1 to 60 minutes');
    expect(await liveGrants(dirs().grantsDir, 'feat-1', now)).toEqual([]);
  });

  it('refuses every grant of a box whose role is broken', async () => {
    await writeRole('web-dev', '{ broken');
    await saveBoxRole(records, 'feat-1', 'web-dev');
    const warned: string[] = [];
    expect(() => grantsOfBox(dirs(), 'feat-1', (w) => warned.push(w))).toThrow(/^role web-dev unreadable on the host: no grant runs$/);
    expect(warned).toEqual([expect.stringContaining(join(roles, 'web-dev', 'role.json'))]);
    expect(grantsOfBox(dirs(), 'feat-2')).toEqual({});
  });
});

describe('box role records', () => {
  it('keeps which role a box has, private to the user, until the box goes', async () => {
    await saveBoxRole(records, 'feat-1', 'web-dev');
    expect(boxRole(records, 'feat-1')).toBe('web-dev');
    expect((await stat(join(records, 'feat-1'))).mode & 0o777).toBe(0o600);
    expect((await stat(records)).mode & 0o777).toBe(0o700);
    await forgetBoxRole(records, 'feat-1');
    expect(boxRole(records, 'feat-1')).toBeUndefined();
    await forgetBoxRole(records, 'feat-1');
  });

  it('gives no role for a box without a record, or a record that is not a role name', async () => {
    expect(boxRole(records, 'feat-2')).toBeUndefined();
    await mkdir(records, { recursive: true });
    await writeFile(join(records, 'feat-3'), '../etc');
    expect(boxRole(records, 'feat-3')).toBeUndefined();
  });
});

describe('roleAllowOf', () => {
  it("gives a box its role's hosts, and nothing to a box without one", async () => {
    await writeRole('web-dev', { allow: ['example.com'] });
    await saveBoxRole(records, 'feat-1', 'web-dev');
    const allow = roleAllowOf({ rolesDir: roles, recordsDir: records, warn: () => undefined });
    expect(allow('feat-1')).toEqual(['example.com']);
    expect(allow('feat-2')).toEqual([]);
    expect(allow(undefined)).toEqual([]);
  });

  it('falls back to nothing, and says so, when the role is gone or broken', async () => {
    const warnings: string[] = [];
    await saveBoxRole(records, 'feat-1', 'gone');
    await writeRole('broken', '{');
    await saveBoxRole(records, 'feat-2', 'broken');
    const allow = roleAllowOf({ rolesDir: roles, recordsDir: records, warn: (w) => warnings.push(w) });
    expect(allow('feat-1')).toEqual([]);
    expect(allow('feat-2')).toEqual([]);
    expect(allow('feat-1')).toEqual([]);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('feat-1');
  });

  it('reads the role file each time, so an edit takes effect without a restart', async () => {
    await writeRole('web-dev', { allow: ['a.example.com'] });
    await saveBoxRole(records, 'feat-1', 'web-dev');
    const allow = roleAllowOf({ rolesDir: roles, recordsDir: records, warn: () => undefined });
    expect(allow('feat-1')).toEqual(['a.example.com']);
    await writeRole('web-dev', { allow: ['b.example.com'] });
    expect(allow('feat-1')).toEqual(['b.example.com']);
  });
});

describe('requireBoxRole', () => {
  it('lets work in when the recipe names the role the box was made with, or both have none', async () => {
    await saveBoxRole(records, 'feat-1', 'web-dev');
    requireBoxRole(records, 'feat-1', 'web-dev');
    requireBoxRole(records, 'feat-2', undefined);
  });

  it('refuses a recipe naming another role, a role for a box made without one, and none for a box made with one', async () => {
    await saveBoxRole(records, 'feat-1', 'web-dev');
    expect(() => requireBoxRole(records, 'feat-1', 'ops')).toThrow('box feat-1 was made with role web-dev, but this repo\'s recipe names role ops');
    expect(() => requireBoxRole(records, 'feat-2', 'web-dev')).toThrow('made with no role');
    expect(() => requireBoxRole(records, 'feat-1', undefined)).toThrow('names no role');
  });
});

describe('roleSecretOf', () => {
  it("reads a secret of the box's role on every call, and nothing for a box without that role", async () => {
    await writeRole('web-dev', {});
    await writeFile(join(roles, 'web-dev', 'github-token'), 'tok-1\n', { mode: 0o600 });
    await saveBoxRole(records, 'feat-1', 'web-dev');
    const secret = roleSecretOf({ rolesDir: roles, recordsDir: records, warn: () => undefined });
    expect(secret('feat-1', 'github-token')).toBe('tok-1');
    await writeFile(join(roles, 'web-dev', 'github-token'), 'tok-2', { mode: 0o600 });
    expect(secret('feat-1', 'github-token')).toBe('tok-2');
    expect(secret('feat-2', 'github-token')).toBeUndefined();
    expect(secret('feat-1', 'other-token')).toBeUndefined();
  });

  it('refuses a secret other users could read, and an empty one, saying so once', async () => {
    const warnings: string[] = [];
    await writeRole('web-dev', {});
    await saveBoxRole(records, 'feat-1', 'web-dev');
    const file = join(roles, 'web-dev', 'github-token');
    await writeFile(file, 'tok', { mode: 0o600 });
    await chmod(file, 0o640);
    const secret = roleSecretOf({ rolesDir: roles, recordsDir: records, warn: (w) => warnings.push(w) });
    expect(secret('feat-1', 'github-token')).toBeUndefined();
    expect(secret('feat-1', 'github-token')).toBeUndefined();
    expect(warnings).toHaveLength(1);
    await chmod(file, 0o600);
    await writeFile(file, '  \n');
    expect(secret('feat-1', 'github-token')).toBeUndefined();
  });
});

describe('githubAuthorization', () => {
  it('gives git Basic with x-access-token and the API a bearer', () => {
    expect(githubAuthorization('github.com', 'tok')).toBe(`Basic ${Buffer.from('x-access-token:tok').toString('base64')}`);
    expect(githubAuthorization('api.github.com', 'tok')).toBe('Bearer tok');
  });
});
