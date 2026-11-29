import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FileProjectIdentity } from './file-project-identity';

let base: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'tarfa-project-')));
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const at = (...parts: string[]) => join(base, ...parts);

async function file(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, 'utf8');
}

async function repo(dir: string): Promise<void> {
  await mkdir(join(dir, '.git'), { recursive: true });
}

// A linked worktree at `dir` of the repo whose common git dir is `commonDir`.
async function worktree(commonDir: string, name: string, dir: string): Promise<void> {
  const gitDir = join(commonDir, 'worktrees', name);
  await file(join(gitDir, 'commondir'), '../..\n');
  await file(join(dir, '.git'), `gitdir: ${gitDir}\n`);
}

const rootOf = async (path: string) => (await new FileProjectIdentity(base).identify(path)).root;

describe('FileProjectIdentity: project root', () => {
  it('resolves a subfolder to its repo', async () => {
    await repo(at('acme'));
    await mkdir(at('acme', 'pkg', 'web'), { recursive: true });
    expect(await rootOf(at('acme', 'pkg', 'web'))).toBe(at('acme'));
  });

  it('resolves a worktree inside the repo to the main checkout', async () => {
    await repo(at('acme'));
    await worktree(at('acme', '.git'), 'x', at('acme', '.worktrees', 'x'));
    expect(await rootOf(at('acme', '.worktrees', 'x'))).toBe(at('acme'));
  });

  it('resolves a sibling worktree to the main checkout', async () => {
    await repo(at('acme'));
    await worktree(at('acme', '.git'), 'x', at('acme-x'));
    expect(await rootOf(at('acme-x'))).toBe(at('acme'));
  });

  it('treats a submodule as its own project, also inside a worktree', async () => {
    await repo(at('acme'));
    await mkdir(at('acme', '.git', 'modules', 'lib'), { recursive: true });
    await file(at('acme', 'lib', '.git'), 'gitdir: ../.git/modules/lib\n');
    expect(await rootOf(at('acme', 'lib'))).toBe(at('acme', 'lib'));

    await worktree(at('acme', '.git'), 'x', at('acme', '.worktrees', 'x'));
    await mkdir(at('acme', '.git', 'worktrees', 'x', 'modules', 'lib'), { recursive: true });
    await file(at('acme', '.worktrees', 'x', 'lib', '.git'), `gitdir: ${at('acme', '.git', 'worktrees', 'x', 'modules', 'lib')}\n`);
    expect(await rootOf(at('acme', '.worktrees', 'x', 'lib'))).toBe(at('acme', '.worktrees', 'x', 'lib'));
  });

  it('resolves the worktrees of a bare repo to the folder holding it', async () => {
    await file(at('acme', 'repo.git', 'HEAD'), 'ref: refs/heads/main\n');
    await worktree(at('acme', 'repo.git'), 'main', at('acme', 'main'));
    expect(await rootOf(at('acme', 'main'))).toBe(at('acme'));
  });

  it('uses the folder itself when it is in no repo', async () => {
    await mkdir(at('notes'), { recursive: true });
    expect(await rootOf(at('notes'))).toBe(at('notes'));
  });

  it('files a plain folder inside a repo under that repo', async () => {
    await repo(at('acme'));
    await mkdir(at('acme', 'notes'), { recursive: true });
    expect(await rootOf(at('acme', 'notes'))).toBe(at('acme'));
  });

  it('ignores a repo at the base, so every folder is not one project', async () => {
    await repo(base);
    await mkdir(at('foo'), { recursive: true });
    expect(await rootOf(at('foo'))).toBe(at('foo'));
  });

  it('follows a symlinked checkout to the real repo', async () => {
    await repo(at('acme'));
    await mkdir(at('acme', 'pkg'), { recursive: true });
    await symlink(at('acme'), at('alias'));
    expect(await rootOf(at('alias', 'pkg'))).toBe(at('acme'));
  });

  it('reports a root under a symlinked base by the base the agent was given', async () => {
    await repo(at('real', 'acme-org', 'widgets'));
    await symlink(at('real'), at('link'));
    const identity = new FileProjectIdentity(at('link'));
    expect((await identity.identify(at('real', 'acme-org', 'widgets'))).root).toBe(at('link', 'acme-org', 'widgets'));
    expect((await identity.identify(at('link', 'acme-org', 'widgets'))).root).toBe(at('link', 'acme-org', 'widgets'));
  });

  it('falls back to the path when it does not exist', async () => {
    expect(await rootOf(at('gone'))).toBe(at('gone'));
  });
});

describe('FileProjectIdentity: color', () => {
  it('reads the project file, lowercased', async () => {
    await repo(at('acme'));
    await file(at('acme', '.tarfa.json'), '{"color":"#1C805A"}');
    expect(await new FileProjectIdentity(base).identify(at('acme'))).toEqual({ root: at('acme'), color: '#1c805a', source: 'project' });
  });

  it('reads a company file above the project, the base included', async () => {
    await repo(at('acme-org', 'widgets'));
    await file(at('acme-org', '.tarfa.json'), '{"color":"#0175c2"}');
    expect(await new FileProjectIdentity(base).identify(at('acme-org', 'widgets'))).toEqual({ root: at('acme-org', 'widgets'), color: '#0175c2', source: 'company' });

    await repo(at('solo'));
    await file(at('.tarfa.json'), '{"color":"#e51620"}');
    expect((await new FileProjectIdentity(base).identify(at('solo'))).source).toBe('company');
  });

  it('never reads above the base', async () => {
    await file(at('.tarfa.json'), '{"color":"#e51620"}');
    await repo(at('inner', 'acme'));
    const identity = new FileProjectIdentity(at('inner'));
    expect(await identity.identify(at('inner', 'acme'))).toEqual({ root: at('inner', 'acme') });
  });

  it('does no company walk for a project outside the base', async () => {
    await file(at('outside', '.tarfa.json'), '{"color":"#e51620"}');
    await repo(at('outside', 'acme'));
    await mkdir(at('home'), { recursive: true });
    const identity = new FileProjectIdentity(at('home'));
    expect(await identity.identify(at('outside', 'acme'))).toEqual({ root: at('outside', 'acme') });
  });

  it('treats an invalid file as absent and reports it once', async () => {
    const onInvalid = vi.fn();
    const identity = new FileProjectIdentity(base, onInvalid);
    for (const [name, content] of [['a', '{oops'], ['b', '{"color":"red"}'], ['c', '{"color":"#fff"}']] as const) {
      await repo(at(name));
      await file(at(name, '.tarfa.json'), content);
      expect(await identity.identify(at(name))).toEqual({ root: at(name) });
      await identity.identify(at(name));
    }
    expect(onInvalid).toHaveBeenCalledTimes(3);
  });

  it('re-reads a file once it changes', async () => {
    await repo(at('acme'));
    await file(at('acme', '.tarfa.json'), '{"color":"#111111"}');
    const identity = new FileProjectIdentity(base);
    expect((await identity.identify(at('acme'))).color).toBe('#111111');
    await file(at('acme', '.tarfa.json'), '{"color":"#222222"}');
    const later = new Date(Date.now() + 5000);
    await utimes(at('acme', '.tarfa.json'), later, later);
    expect((await identity.identify(at('acme'))).color).toBe('#222222');
  });
});
