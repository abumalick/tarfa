import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeShell } from '../infrastructure/node-shell';
import type { Shell, ShellOptions, ShellResult } from '../ports/shell';
import { boxPaths, type GuestTarget } from '../vm/vm';
import { buildRecipeImage, loadRecipes, recipeFor, recipeImage, runSeed, type Recipe } from './recipe';

// The suite also runs inside git hooks, which export GIT_DIR / GIT_INDEX_FILE.
const cleanEnv: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], { env: cleanEnv }).toString().trim();
}

function repoAt(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-q', '-m', 'a');
  return dir;
}

let tmp: string;
let root: string;

function writeRecipe(name: string, json: unknown, files: Record<string, string> = {}): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'recipe.json'), JSON.stringify(json));
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
  return dir;
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'box-recipe-')));
  root = join(tmp, 'projects');
  mkdirSync(root);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('loadRecipes', () => {
  it('loads each <root>/<name>/recipe.json, with its files resolved inside the recipe dir', () => {
    const dir = writeRecipe('acme', { project: '/srv/acme', dockerfile: 'Dockerfile', seed: 'seed.sh', notes: 'BOX.md', mem: '2560m', cpus: 2 });
    writeRecipe('plain', { project: '/srv/plain' });
    expect(loadRecipes(root)).toEqual([
      { name: 'acme', dir, project: '/srv/acme', dockerfile: join(dir, 'Dockerfile'), seed: join(dir, 'seed.sh'), notes: join(dir, 'BOX.md'), memMiB: 2560, cpus: 2 },
      { name: 'plain', dir: join(root, 'plain'), project: '/srv/plain' },
    ]);
  });

  it('returns no recipes when the root does not exist, and skips a dir with no recipe.json', () => {
    expect(loadRecipes(join(tmp, 'missing'))).toEqual([]);
    mkdirSync(join(root, 'empty'));
    expect(loadRecipes(root)).toEqual([]);
  });

  it.each([
    ['dockerfile', '../x'],
    ['dockerfile', 'sub/../../x'],
    ['seed', '/usr/bin/seed'],
    ['notes', '..'],
    ['notes', ''],
  ])('refuses %s %j, which would leave the recipe dir', (key, value) => {
    writeRecipe('acme', { project: '/srv/acme', [key]: value });
    expect(() => loadRecipes(root)).toThrow(key);
  });

  it('refuses a relative project, a bad mem or cpus, and a recipe name that is not a box name', () => {
    writeRecipe('acme', { project: 'srv/acme' });
    expect(() => loadRecipes(root)).toThrow('project must be an absolute path');
    writeRecipe('acme', { project: '/srv/acme', mem: 'lots' });
    expect(() => loadRecipes(root)).toThrow('invalid memory');
    writeRecipe('acme', { project: '/srv/acme', cpus: 0 });
    expect(() => loadRecipes(root)).toThrow('cpus');
    rmSync(join(root, 'acme'), { recursive: true });
    writeRecipe('Acme', { project: '/srv/acme' });
    expect(() => loadRecipes(root)).toThrow('invalid box name');
  });

  it('reads the role a recipe names, and refuses one no box could carry', () => {
    writeRecipe('acme', { project: '/srv/acme', role: 'dev' });
    expect(loadRecipes(root)[0]!.role).toBe('dev');
    for (const role of ['../x', 3, '']) {
      writeRecipe('acme', { project: '/srv/acme', role });
      expect(() => loadRecipes(root)).toThrow('invalid role');
    }
  });

  it('names the file whose JSON does not parse', () => {
    mkdirSync(join(root, 'acme'));
    writeFileSync(join(root, 'acme', 'recipe.json'), '{');
    expect(() => loadRecipes(root)).toThrow(join(root, 'acme', 'recipe.json'));
  });
});

describe('recipeFor', () => {
  it('matches the project, a subdir of it and a worktree of it, but not a sibling repo or a plain dir', () => {
    const project = repoAt(join(tmp, 'acme'));
    const sibling = repoAt(join(tmp, 'other'));
    const worktree = join(tmp, 'acme-wt');
    git(project, 'worktree', 'add', '-q', worktree, '-b', 'wt');
    mkdirSync(join(project, 'sub'));
    const plain = join(tmp, 'plain');
    mkdirSync(plain);
    const recipes: Recipe[] = [{ name: 'acme', dir: join(root, 'acme'), project }];

    expect(recipeFor(project, recipes)?.name).toBe('acme');
    expect(recipeFor(join(project, 'sub'), recipes)?.name).toBe('acme');
    expect(recipeFor(worktree, recipes)?.name).toBe('acme');
    expect(recipeFor(sibling, recipes)).toBeUndefined();
    expect(recipeFor(plain, recipes)).toBeUndefined();
    expect(recipeFor(join(tmp, 'missing'), recipes)).toBeUndefined();
  });

  it('matches a plain project dir only exactly, and never every dir of a repo it sits in', () => {
    const outer = repoAt(join(tmp, 'outer'));
    const project = join(outer, 'acme');
    mkdirSync(project);
    const recipes: Recipe[] = [{ name: 'acme', dir: join(root, 'acme'), project }];
    expect(recipeFor(project, recipes)?.name).toBe('acme');
    expect(recipeFor(outer, recipes)).toBeUndefined();
  });

  it('runs its git with the environment it is given', () => {
    const project = repoAt(join(tmp, 'acme'));
    const worktree = join(tmp, 'acme-wt');
    git(project, 'worktree', 'add', '-q', worktree, '-b', 'wt');
    const bin = join(tmp, 'bin');
    mkdirSync(bin);
    const log = join(tmp, 'git-env.log');
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { env: cleanEnv }).toString().trim();
    writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "ACME_MARK=$ACME_MARK" >> ${log}\nexec ${realGit} "$@"\n`);
    chmodSync(join(bin, 'git'), 0o755);
    const recipes: Recipe[] = [{ name: 'acme', dir: join(root, 'acme'), project }];
    expect(recipeFor(worktree, recipes, { ...cleanEnv, PATH: `${bin}:${cleanEnv.PATH}`, ACME_MARK: 'given' })?.name).toBe('acme');
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['ACME_MARK=given', 'ACME_MARK=given']);
  });
});

describe('recipeFor with several recipes', () => {
  it('refuses a repository two recipes match, naming both', () => {
    const project = repoAt(join(tmp, 'acme'));
    const worktree = join(tmp, 'acme-wt');
    git(project, 'worktree', 'add', '-q', worktree, '-b', 'wt');
    const recipes: Recipe[] = [
      { name: 'acme', dir: join(root, 'acme'), project },
      { name: 'acme-wt', dir: join(root, 'acme-wt'), project: worktree },
    ];
    expect(() => recipeFor(project, recipes)).toThrow(`recipes acme and acme-wt both match ${project}`);
  });

  it('ignores the git environment of a hook it runs under', () => {
    const project = repoAt(join(tmp, 'acme'));
    const other = repoAt(join(tmp, 'other'));
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(project, '.git');
    try {
      expect(recipeFor(other, [{ name: 'acme', dir: join(root, 'acme'), project }])).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });
});

describe('recipeImage', () => {
  it('is the recipe image with a Dockerfile, the base image without', () => {
    expect(recipeImage({ name: 'acme', dir: '/r/acme', project: '/srv/acme', dockerfile: '/r/acme/Dockerfile' })).toBe('tarfa-box-recipe-acme');
    expect(recipeImage({ name: 'acme', dir: '/r/acme', project: '/srv/acme' })).toBe('tarfa-box-agent');
  });
});

class FakeShell implements Shell {
  calls: { cmd: string; args: readonly string[]; input?: Buffer }[] = [];
  async run(cmd: string, args: readonly string[], opts?: ShellOptions): Promise<ShellResult> {
    this.calls.push({ cmd, args, input: opts?.input });
    return { code: 0, stdout: Buffer.from(cmd === 'tar' ? 'TAR' : ''), stderr: '' };
  }
}

const target: GuestTarget = { paths: boxPaths('/state'), sshPort: 47122 };

describe('buildRecipeImage', () => {
  it('pipes a tar of the recipe dir to docker build in the VM, tagged for the recipe', async () => {
    const shell = new FakeShell();
    await buildRecipeImage(shell, target, { name: 'acme', dir: '/r/acme', project: '/srv/acme', dockerfile: '/r/acme/box/Containerfile' });
    expect(shell.calls[0]).toMatchObject({ cmd: 'tar', args: ['-C', '/r/acme', '-c', '.'] });
    const build = shell.calls[1]!;
    expect(build.cmd).toBe('ssh');
    expect(build.input?.toString()).toBe('TAR');
    const guestCmd = build.args.at(-1)!;
    expect(guestCmd).toContain("'docker' 'build' '-t' 'tarfa-box-recipe-acme' '-f' 'box/Containerfile'");
    expect(guestCmd).toContain("'--build-arg' 'HTTPS_PROXY=http://10.0.2.100:3128'");
    expect(guestCmd.endsWith("'-'")).toBe(true);
  });

  it('refuses a recipe with no Dockerfile', async () => {
    await expect(buildRecipeImage(new FakeShell(), target, { name: 'acme', dir: '/r/acme', project: '/srv/acme' })).rejects.toThrow('no dockerfile');
  });
});

describe('runSeed', () => {
  function seedRecipe(script: string): Recipe {
    const dir = join(root, 'acme');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'seed.sh'), `#!/bin/bash\n${script}`);
    chmodSync(join(dir, 'seed.sh'), 0o755);
    return { name: 'acme', dir, project: '/srv/acme', seed: join(dir, 'seed.sh') };
  }

  it('runs the seed in the project dir with the env it is given, and parses its host:box lines', async () => {
    const project = join(tmp, 'acme');
    mkdirSync(project);
    const recipe = seedRecipe('echo "$PWD/conf.json:/work/conf.json"\necho\necho "/data/$SEED_VAR:/work/data"\necho "${HOME_VAR:-unset}" >&2');
    const extras = await runSeed(new NodeShell(), recipe, project, { PATH: process.env.PATH, SEED_VAR: 'fixtures' });
    expect(extras).toEqual([
      { hostPath: join(project, 'conf.json'), boxPath: '/work/conf.json' },
      { hostPath: '/data/fixtures', boxPath: '/work/data' },
    ]);
  });

  it('refuses a relative host path in the seed output', async () => {
    const recipe = seedRecipe('echo "conf.json:/work/conf.json"');
    await expect(runSeed(new NodeShell(), recipe, tmp, { PATH: process.env.PATH })).rejects.toThrow('must be an absolute path');
  });

  it('fails with the seed exit code and stderr', async () => {
    const recipe = seedRecipe('echo broken >&2; exit 4');
    await expect(runSeed(new NodeShell(), recipe, tmp, { PATH: process.env.PATH })).rejects.toThrow(/exit 4.*broken/);
  });

  it('returns no extras for a recipe with no seed', async () => {
    expect(await runSeed(new NodeShell(), { name: 'acme', dir: root, project: '/srv/acme' }, tmp, {})).toEqual([]);
  });
});
