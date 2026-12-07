import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { boxAttachProxyArgv } from './box-attach-proxy-argv';

const AGENT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('boxAttachProxyArgv', () => {
  it('runs the sources under tsx with this node, from a clone', () => {
    const [node, flag, loader, script] = boxAttachProxyArgv(join(AGENT, 'src', 'infrastructure', 'box-attach-proxy-argv.ts'));
    expect([node, flag, script]).toEqual([process.execPath, '--import', join(AGENT, 'src', 'box-attach-proxy.ts')]);
    expect(existsSync(fileURLToPath(loader!))).toBe(true);
    expect(loader).toBe(pathToFileURL(fileURLToPath(loader!)).href);
  });

  it('runs the bundled proxy beside the running bundle, from the package', () => {
    expect(boxAttachProxyArgv(join(AGENT, 'package.json'))).toEqual([process.execPath, join(AGENT, 'dist', 'box-attach-proxy.js')]);
  });
});
