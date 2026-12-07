import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { packageRoot } from './package-root';

// How a pane runs the attach proxy: this very node, on this checkout's or package's own proxy, so
// a worktree's agent (`pnpm serve:agent`) and the installed release each run their own code and
// never a `tarfa` found on PATH. From sources (a clone runs them through tsx) it is the .ts file
// under tsx's loader; from the package, the bundled dist/box-attach-proxy.js.
export function boxAttachProxyArgv(file: string = fileURLToPath(import.meta.url)): string[] {
  const root = packageRoot(file);
  if (!file.endsWith('.ts')) return [process.execPath, join(root, 'dist', 'box-attach-proxy.js')];
  const tsx = createRequire(file).resolve('tsx');
  return [process.execPath, '--import', pathToFileURL(tsx).href, join(root, 'src', 'box-attach-proxy.ts')];
}
