import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import type { WorkspaceProject } from '@tarfa/contracts';
import type { ProjectIdentityPort } from '../ports/project-identity-port';

export const PROJECT_FILE = '.tarfa.json';
const COLOR = /^#[0-9a-fA-F]{6}$/;

export interface ResolvedProject {
  project: WorkspaceProject;
  // The `.tarfa.json` the color came from.
  file?: string;
}

// Finds a workspace's project from the filesystem alone (no git process): the main checkout of
// its repo, so worktrees and subfolders share one project. `base` (the agent's default path, else
// home) bounds it: a repo at or above the base would make every folder one project, so the folder
// itself is used then, and no `.tarfa.json` above the base is read.
export class FileProjectIdentity implements ProjectIdentityPort {
  private readonly roots = new Map<string, Promise<string>>();
  private readonly colors = new Map<string, { mtimeMs: number; color: string | null }>();
  private realBase: Promise<string> | null = null;

  constructor(
    private readonly base: string,
    private readonly onInvalid: (file: string, problem: string) => void = () => {},
  ) {}

  async identify(projectPath: string): Promise<WorkspaceProject> {
    return (await this.resolve(projectPath)).project;
  }

  async resolve(projectPath: string): Promise<ResolvedProject> {
    try {
      const real = await this.rootOf(projectPath);
      const base = await this.baseDir();
      const root = this.asGiven(real, base);
      const own = await this.colorIn(real);
      if (own) return { project: { root, color: own.color, source: 'project' }, file: own.file };
      if (!within(real, base)) return { project: { root } };
      for (let dir = dirname(real); within(dir, base) || dir === base; dir = dirname(dir)) {
        const company = await this.colorIn(dir);
        if (company) return { project: { root, color: company.color, source: 'company' }, file: company.file };
        if (dir === base) break;
      }
      return { project: { root } };
    } catch {
      return { project: { root: projectPath } };
    }
  }

  // The phone labels a root against the default path it was paired with, the base as configured,
  // so a root under a base reached through a symlink is spelled under that base, not its target.
  private asGiven(real: string, realBase: string): string {
    if (this.base === realBase || !(real === realBase || within(real, realBase))) return real;
    return this.base.replace(/\/+$/, '') + real.slice(realBase.length);
  }

  baseDir(): Promise<string> {
    return (this.realBase ??= realpath(this.base).catch(() => this.base));
  }

  rootOf(projectPath: string): Promise<string> {
    let root = this.roots.get(projectPath);
    if (!root) this.roots.set(projectPath, (root = this.findRoot(projectPath)));
    return root;
  }

  private async findRoot(projectPath: string): Promise<string> {
    const path = await realpath(projectPath).catch(() => projectPath);
    const base = await this.baseDir();
    for (let dir = path; ; dir = dirname(dir)) {
      const root = await repoRootAt(dir);
      if (root) return within(base, root) || root === base ? path : root;
      if (dirname(dir) === dir) return path;
    }
  }

  private async colorIn(dir: string): Promise<{ color: string; file: string } | null> {
    const file = join(dir, PROJECT_FILE);
    const mtimeMs = await stat(file).then((s) => s.mtimeMs, () => null);
    if (mtimeMs === null) return null;
    let cached = this.colors.get(file);
    if (!cached || cached.mtimeMs !== mtimeMs) {
      cached = { mtimeMs, color: await this.readColor(file) };
      this.colors.set(file, cached);
    }
    return cached.color ? { color: cached.color, file } : null;
  }

  private async readColor(file: string): Promise<string | null> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(file, 'utf8'));
    } catch (err) {
      this.onInvalid(file, err instanceof SyntaxError ? 'not valid JSON' : String(err));
      return null;
    }
    const color = (parsed as { color?: unknown } | null)?.color;
    if (color === undefined) return null;
    if (typeof color !== 'string' || !COLOR.test(color)) {
      this.onInvalid(file, `"color" must be #RRGGBB, got ${JSON.stringify(color)}`);
      return null;
    }
    return color.toLowerCase();
  }
}

// Whether `path` lies strictly below `dir`.
export function within(path: string, dir: string): boolean {
  return path.startsWith(dir.endsWith(sep) ? dir : dir + sep);
}

// The main checkout of the repo whose `.git` sits in `dir`, or null when `dir` has none. A `.git`
// file points at a worktree's or a submodule's git dir: a worktree's has a `commondir` leading to
// the shared one, whose parent holds the main checkout (or, for a bare repo, the repo itself); a
// submodule's has none, and the submodule is its own project.
async function repoRootAt(dir: string): Promise<string | null> {
  const dotGit = join(dir, '.git');
  const kind = await stat(dotGit).then((s) => (s.isDirectory() ? 'dir' : 'file'), () => null);
  if (kind === null) return null;
  if (kind === 'dir') return dir;
  const pointer = /^gitdir:\s*(.+)$/m.exec(await readFile(dotGit, 'utf8'))?.[1]?.trim();
  if (!pointer) return dir;
  const gitDir = resolve(dir, pointer);
  const common = await readFile(join(gitDir, 'commondir'), 'utf8').then((c) => c.trim(), () => null);
  if (!common) return dir;
  return realpath(dirname(resolve(gitDir, common))).catch(() => dirname(resolve(gitDir, common)));
}
