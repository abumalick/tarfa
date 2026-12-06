import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_ALLOWLIST: readonly string[] = [
  'archive.ubuntu.com',
  'security.ubuntu.com',
  '*.archive.ubuntu.com',
  'ports.ubuntu.com',
  'registry.npmjs.org',
  'pypi.org',
  'files.pythonhosted.org',
  'registry-1.docker.io',
  'auth.docker.io',
  'production.cloudflare.docker.com',
  'production.cloudfront.docker.com',
  '*.docker.io',
  'ghcr.io',
  'pkg-containers.githubusercontent.com',
  'storage.googleapis.com',
  'claude.ai',
  'downloads.claude.ai',
  'cdn.playwright.dev',
  'playwright.download.prss.microsoft.com',
];

export const ALLOWLIST_EXTRAS_PATH = join(homedir(), '.config', 'tarfa-box', 'allowlist.txt');

export function readAllowlistExtras(path: string = ALLOWLIST_EXTRAS_PATH): string[] {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}
