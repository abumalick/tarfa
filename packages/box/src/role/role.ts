import { randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BOX_NAME_RE, parseBoxName } from '../box/name';
import { NUMERIC_LAST_LABEL } from '../egress/allowlist';
import { GrantRefused, parseGrants, saveGrant, type RoleGrant } from '../grant/grant';

export { grantExpiry } from '../grant/grant';
import { CONFIG_DIR } from '../paths';
import { isRecord, parseJson } from '../shared';

/** What a box may do beyond the base: the extra hosts its egress may reach, and its grants. */
export interface Role {
  name: string;
  allow: string[];
  /** Per-task grants a box of this role may be given (`grant/grant.ts`). */
  grants: Record<string, RoleGrant>;
}

export const ROLES_DIR = join(CONFIG_DIR, 'roles');

// The allowlist's own match: a host name, or `*.` and a name of two labels or more (`*.com`
// would open a whole top-level domain). No port, scheme, IP or trailing dot.
const HOST = /^(\*\.[a-z0-9-]+\.)?[a-z0-9-]+(\.[a-z0-9-]+)*$/;

function parseRoleName(name: string): string {
  if (!BOX_NAME_RE.test(name)) throw new Error(`invalid role name: ${JSON.stringify(name)}`);
  return name;
}

/** `<root>/<name>/role.json`: `{ "allow": ["example.com", "*.example.org"] }`. */
export function loadRole(name: string, root = ROLES_DIR): Role {
  const path = join(root, parseRoleName(name), 'role.json');
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`no role ${JSON.stringify(name)} (${path})`);
    throw error;
  }
  const json = parseJson(text);
  if (!isRecord(json)) throw new Error(`${path}: not a JSON object`);
  const { allow = [], grants } = json;
  if (!Array.isArray(allow)) throw new Error(`${path}: allow must be a list of hosts`);
  return {
    name,
    allow: allow.map((entry: unknown) => {
      const host = typeof entry === 'string' ? entry.trim().toLowerCase() : '';
      if (!HOST.test(host) || NUMERIC_LAST_LABEL.test(host)) throw new Error(`${path}: not a host: ${JSON.stringify(entry)}`);
      return host;
    }),
    grants: parseGrants(grants, join(root, parseRoleName(name)), path),
  };
}

/** The role a box was made with, kept on the host where the box cannot change it. */
export async function saveBoxRole(dir: string, box: string, role: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, parseBoxName(box));
  const part = `${file}.${randomBytes(4).toString('hex')}.part`;
  await writeFile(part, parseRoleName(role), { mode: 0o600, flag: 'wx' });
  await rename(part, file);
}

export async function forgetBoxRole(dir: string, box: string): Promise<void> {
  await rm(join(dir, parseBoxName(box)), { force: true });
}

export function boxRole(dir: string, box: string): string | undefined {
  let role: string;
  try {
    role = readFileSync(join(dir, parseBoxName(box)), 'utf8').trim();
  } catch {
    return undefined;
  }
  return BOX_NAME_RE.test(role) ? role : undefined;
}

/**
 * The extra hosts of each box's role, read on every call so an edit to a role takes effect at once.
 * A box with no role, or whose role is gone or broken, gets none: it falls back to the base list.
 */
export function roleAllowOf(opts: { rolesDir: string; recordsDir: string; warn: (message: string) => void }): (box: string | undefined) => string[] {
  // Said once per box and failure, not on every request of a box whose role stays broken.
  const warned = new Map<string, string>();
  return (box) => {
    if (box === undefined) return [];
    const role = boxRole(opts.recordsDir, box);
    if (role === undefined) return [];
    try {
      const allow = loadRole(role, opts.rolesDir).allow;
      warned.delete(box);
      return allow;
    } catch (error) {
      const warning = `box ${box}: role ${role} unreadable, base list only: ${error instanceof Error ? error.message : String(error)}`;
      if (warned.get(box) !== warning) opts.warn(warning);
      warned.set(box, warning);
      return [];
    }
  };
}

interface RoleDirs {
  rolesDir: string;
  recordsDir: string;
}

/**
 * The grants the role of `box` offers: none for a box made with no role. A broken role refuses; the
 * box is told only its name, `warn` gets the rest (it holds host paths).
 */
export function grantsOfBox(dirs: RoleDirs, box: string, warn?: (message: string) => void): Record<string, RoleGrant> {
  const role = boxRole(dirs.recordsDir, box);
  if (role === undefined) return {};
  try {
    return loadRole(role, dirs.rolesDir).grants;
  } catch (error) {
    warn?.(`box ${box}: role ${role} unreadable, no grant runs: ${error instanceof Error ? error.message : String(error)}`);
    throw new GrantRefused(`role ${role} unreadable on the host: no grant runs`);
  }
}

/** Gives `box` its role's grant `name` for `minutes` (the grant's maxMinutes when left out). */
export async function giveGrant(dirs: RoleDirs & { grantsDir: string }, box: string, name: string, minutes: number | undefined, now: Date): Promise<{ grant: RoleGrant; expires: Date }> {
  const grant = grantsOfBox(dirs, box)[name];
  if (!grant) throw new Error(`the role of box ${box} offers no grant ${JSON.stringify(name)}`);
  const length = minutes ?? grant.maxMinutes;
  if (!Number.isInteger(length) || length < 1 || length > grant.maxMinutes) throw new Error(`grant ${name} lasts 1 to ${grant.maxMinutes} minutes`);
  const expires = new Date(now.getTime() + length * 60_000);
  await saveGrant(dirs.grantsDir, box, name, expires);
  return { grant, expires };
}

/** Refuses work whose recipe names a role other than the one the box was made for. */
export function requireBoxRole(dir: string, box: string, recipeRole: string | undefined): void {
  const made = boxRole(dir, box);
  if (made === recipeRole) return;
  const name = (role: string | undefined) => (role === undefined ? 'no role' : `role ${role}`);
  throw new Error(`box ${box} was made with ${name(made)}, but this repo's recipe names ${name(recipeRole)}: make a new box for it`);
}

/** The GitHub token of a box's role: `<role dir>/github-token`, which the egress broker sends for it. */
export const GITHUB_TOKEN_FILE = 'github-token';

/**
 * A secret file of each box's role, read on every call. A file other users could read is refused
 * (and said once): a role's credential must stay the operator's.
 */
export function roleSecretOf(opts: { rolesDir: string; recordsDir: string; warn: (message: string) => void }): (box: string, file: string) => string | undefined {
  const warned = new Set<string>();
  return (box, file) => {
    const role = boxRole(opts.recordsDir, box);
    if (role === undefined) return undefined;
    const path = join(opts.rolesDir, role, file);
    let secret: string;
    try {
      if ((statSync(path).mode & 0o077) !== 0) {
        if (!warned.has(path)) opts.warn(`${path} is readable by other users; not used until it is 0600`);
        warned.add(path);
        return undefined;
      }
      secret = readFileSync(path, 'utf8').trim();
    } catch {
      return undefined;
    }
    return secret === '' ? undefined : secret;
  };
}

/** The Authorization GitHub takes for `token` on `host`: git's smart HTTP wants Basic, the API a bearer. */
export function githubAuthorization(host: string, token: string): string {
  return host === 'github.com' ? `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` : `Bearer ${token}`;
}
