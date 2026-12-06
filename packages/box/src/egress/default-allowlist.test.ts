import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_ALLOWLIST, readAllowlistExtras } from './default-allowlist';

describe('readAllowlistExtras', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('returns no extras when the file is missing', () => {
    dir = mkdtempSync(join(tmpdir(), 'box-allowlist-'));
    expect(readAllowlistExtras(join(dir, 'allowlist.txt'))).toEqual([]);
  });

  it('reads one entry per line, skipping blanks and comments', () => {
    dir = mkdtempSync(join(tmpdir(), 'box-allowlist-'));
    const path = join(dir, 'allowlist.txt');
    writeFileSync(path, '# extras\nfoo.example\n\n  *.bar.example  \n   # indented comment\n');
    expect(readAllowlistExtras(path)).toEqual(['foo.example', '*.bar.example']);
  });
});

describe('DEFAULT_ALLOWLIST', () => {
  it('admits the Docker Hub blob CDN that registry pulls redirect to', () => {
    expect(DEFAULT_ALLOWLIST).toContain('production.cloudfront.docker.com');
  });
});
