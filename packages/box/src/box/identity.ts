import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BOX_NAME_RE, parseBoxName } from './name';

/**
 * What every box sent before boxes had a token, and what boxes made by an older release still send.
 * The model proxy takes it as an anonymous box until a release that makes tokens is on every machine.
 */
export const LEGACY_PLACEHOLDER = 'box-proxy';

const SECRET_RE = /^[0-9a-f]{64}$/;

function digest(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

/** `<name>.<64 hex>`: the name says which hash to check, the secret proves it. */
export function newBoxToken(name: string): string {
  return `${parseBoxName(name)}.${randomBytes(32).toString('hex')}`;
}

/** Keeps the token's hash only, so the host holds nothing a box could present. */
export async function saveBoxToken(dir: string, name: string, token: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, parseBoxName(name));
  const part = `${file}.${randomBytes(4).toString('hex')}.part`;
  await writeFile(part, digest(token).toString('hex'), { mode: 0o600, flag: 'wx' });
  await rename(part, file);
}

export async function forgetBoxToken(dir: string, name: string): Promise<void> {
  await rm(join(dir, parseBoxName(name)), { force: true });
}

/** The box a token belongs to, or undefined. Read per request, so a removed box is refused at once. */
export async function boxOfToken(dir: string, token: string): Promise<string | undefined> {
  const dot = token.indexOf('.');
  const name = token.slice(0, dot);
  if (dot < 0 || !BOX_NAME_RE.test(name) || !SECRET_RE.test(token.slice(dot + 1))) return undefined;
  let stored: Buffer;
  try {
    stored = Buffer.from((await readFile(join(dir, name), 'utf8')).trim(), 'hex');
  } catch {
    return undefined;
  }
  const presented = digest(token);
  return stored.length === presented.length && timingSafeEqual(stored, presented) ? name : undefined;
}
