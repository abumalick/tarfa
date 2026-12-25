import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BOX_NAME_RE, parseBoxName } from '../box/name';
import { CONFIG_DIR } from '../paths';
import { isRecord, parseJson } from '../shared';

/** What a box may do beyond the base: today, the extra hosts its egress may reach. */
export interface Role {
  name: string;
  allow: string[];
}

export const ROLES_DIR = join(CONFIG_DIR, 'roles');

// The allowlist's own match: a host name, or `*.` and one. No port, scheme, IP or trailing dot.
const HOST = /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*$/;
const NUMERIC_LAST_LABEL = /(^|\.)(\d+|0x[0-9a-f]*)$/;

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
  const { allow = [] } = json;
  if (!Array.isArray(allow)) throw new Error(`${path}: allow must be a list of hosts`);
  return {
    name,
    allow: allow.map((entry: unknown) => {
      const host = typeof entry === 'string' ? entry.trim().toLowerCase() : '';
      if (!HOST.test(host) || NUMERIC_LAST_LABEL.test(host)) throw new Error(`${path}: not a host: ${JSON.stringify(entry)}`);
      return host;
    }),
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
  return (box) => {
    if (box === undefined) return [];
    const role = boxRole(opts.recordsDir, box);
    if (role === undefined) return [];
    try {
      return loadRole(role, opts.rolesDir).allow;
    } catch (error) {
      opts.warn(`box ${box}: role ${role} unreadable, base list only: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  };
}

/** Refuses work whose recipe names a role other than the one the box was made for. */
export function requireBoxRole(dir: string, box: string, recipeRole: string | undefined): void {
  const made = boxRole(dir, box);
  if (made === recipeRole) return;
  const name = (role: string | undefined) => (role === undefined ? 'no role' : `role ${role}`);
  throw new Error(`box ${box} was made with ${name(made)}, but this repo's recipe names ${name(recipeRole)}: make a new box for it`);
}
