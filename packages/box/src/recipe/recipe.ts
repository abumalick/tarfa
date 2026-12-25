import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, normalize, relative, sep } from 'node:path';
import { buildImage } from '../box/boxes';
import { BOX_IMAGE, parseCpus, parseMemMiB } from '../box/container-args';
import { BOX_NAME_RE, parseBoxName } from '../box/name';
import { hostEnv, parseExtra, requireAbsolute, SAFE_CONFIG, type Extra } from '../git/transfer';
import { CONFIG_DIR } from '../paths';
import { OutputLimitError, type Shell } from '../ports/shell';
import { isRecord, MIB, parseJson } from '../shared';
import type { GuestTarget } from '../vm/vm';

const SEED_TIMEOUT_MS = 30 * 60_000;
const MAX_SEED_STDOUT_BYTES = MIB;
const MAX_RECIPE_TAR_BYTES = 64 * MIB;

/** A project's box setup, kept outside every repo. File paths are absolute, inside `dir`. */
export interface Recipe {
  name: string;
  dir: string;
  project: string;
  dockerfile?: string;
  seed?: string;
  notes?: string;
  memMiB?: number;
  cpus?: number;
  /** The role its boxes get (`role/role.ts`). */
  role?: string;
}

export const RECIPES_DIR = join(CONFIG_DIR, 'projects');

/** A file name that stays inside the recipe dir: no absolute path, no `..`. */
function recipeFile(dir: string, file: unknown, key: string, path: string): string | undefined {
  if (file === undefined) return undefined;
  if (typeof file !== 'string' || file === '' || isAbsolute(file) || normalize(file).split(sep).includes('..')) {
    throw new Error(`${path}: ${key} must name a file inside the recipe dir: ${JSON.stringify(file)}`);
  }
  return join(dir, file);
}

function parseRecipe(name: string, dir: string, path: string): Recipe {
  const json = parseJson(readFileSync(path, 'utf8'));
  if (!isRecord(json)) throw new Error(`${path}: not a JSON object`);
  const { project, mem, cpus, role } = json;
  if (typeof project !== 'string' || !isAbsolute(project)) throw new Error(`${path}: project must be an absolute path: ${JSON.stringify(project)}`);
  if (mem !== undefined && typeof mem !== 'string') throw new Error(`${path}: invalid memory: ${JSON.stringify(mem)}`);
  if (cpus !== undefined && typeof cpus !== 'number') throw new Error(`${path}: invalid cpus: ${JSON.stringify(cpus)}`);
  if (role !== undefined && (typeof role !== 'string' || !BOX_NAME_RE.test(role))) throw new Error(`${path}: invalid role: ${JSON.stringify(role)}`);
  const recipe: Recipe = { name, dir, project, ...(role === undefined ? {} : { role }) };
  const files = { dockerfile: json.dockerfile, seed: json.seed, notes: json.notes };
  for (const [key, value] of Object.entries(files) as [keyof typeof files, unknown][]) {
    const file = recipeFile(dir, value, key, path);
    if (file !== undefined) recipe[key] = file;
  }
  try {
    if (mem !== undefined) recipe.memMiB = parseMemMiB(mem);
    if (cpus !== undefined) recipe.cpus = parseCpus(String(cpus));
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return recipe;
}

/** Every `<root>/<name>/recipe.json`, by name. */
export function loadRecipes(root = RECIPES_DIR): Recipe[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, 'recipe.json')))
    .map((entry) => entry.name)
    .sort()
    .map((name) => {
      parseBoxName(name);
      const dir = join(root, name);
      return parseRecipe(name, dir, join(dir, 'recipe.json'));
    });
}

function realOrUndefined(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/** `--show-toplevel` and `--git-common-dir` of the repository at `dir`, or undefined outside one. */
function repoOf(dir: string, env: Readonly<Record<string, string | undefined>>): { top: string; commonDir: string } | undefined {
  try {
    const out = execFileSync('git', ['-C', dir, ...SAFE_CONFIG, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], {
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const [top, commonDir] = out.toString('utf8').trim().split('\n');
    const realTop = realOrUndefined(top!);
    const realCommon = realOrUndefined(commonDir!);
    return realTop && realCommon ? { top: realTop, commonDir: realCommon } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The recipe of the project at `projectPath`, itself, inside it, or in one of its git worktrees.
 * Throws when more than one recipe matches. `env` is the whole environment of the git it runs.
 */
export function recipeFor(
  projectPath: string,
  recipes: readonly Recipe[],
  env: Readonly<Record<string, string | undefined>> = hostEnv(),
): Recipe | undefined {
  const real = realOrUndefined(projectPath);
  if (real === undefined) return undefined;
  const repo = repoOf(real, env);
  const matches = recipes.filter((r) => {
    const project = realOrUndefined(r.project);
    if (project === undefined) return false;
    if (project === real) return true;
    if (repo === undefined) return false;
    const recipeRepo = repoOf(project, env);
    // A project that is not its own repository's top would match every dir of the repository it sits in.
    return recipeRepo !== undefined && recipeRepo.top === project && recipeRepo.commonDir === repo.commonDir;
  });
  if (matches.length > 1) throw new Error(`recipes ${matches.map((r) => r.name).join(' and ')} both match ${projectPath}`);
  return matches[0];
}

export function recipeImage(r: Recipe): string {
  return r.dockerfile === undefined ? BOX_IMAGE : `tarfa-box-recipe-${parseBoxName(r.name)}`;
}

/** Builds the recipe's image in the VM, from a tar of the recipe dir. */
export async function buildRecipeImage(shell: Shell, target: GuestTarget, r: Recipe): Promise<void> {
  if (r.dockerfile === undefined) throw new Error(`recipe ${r.name} has no dockerfile`);
  // GNU tar archives symlinks as symlinks: nothing outside the recipe dir goes in.
  const tar = await shell.run('tar', ['-C', r.dir, '-c', '.'], { maxStdoutBytes: MAX_RECIPE_TAR_BYTES }).catch((error: unknown) => {
    throw error instanceof OutputLimitError ? new Error(`recipe dir ${r.dir} is larger than ${MAX_RECIPE_TAR_BYTES / MIB} MB`) : error;
  });
  if (tar.code !== 0) throw new Error(`tar failed: ${tar.stderr.trim()}`);
  await buildImage(shell, target, tar.stdout, { tag: recipeImage(r), dockerfile: relative(r.dir, r.dockerfile) });
}

/**
 * Runs the recipe's seed on the host in the project dir, with `env` as its whole environment. Each
 * line it prints is an extra, `host:box`, with an absolute host path.
 */
export async function runSeed(shell: Shell, r: Recipe, projectPath: string, env: Readonly<Record<string, string | undefined>>): Promise<Extra[]> {
  if (r.seed === undefined) return [];
  const result = await shell.run(r.seed, [], { cwd: projectPath, env, timeoutMs: SEED_TIMEOUT_MS, maxStdoutBytes: MAX_SEED_STDOUT_BYTES });
  if (result.code !== 0) throw new Error(`seed ${r.seed} failed (exit ${result.code}): ${result.stderr.trim()}`);
  return result.stdout
    .toString('utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const extra = parseExtra(line);
      requireAbsolute(extra.hostPath, 'seed extra host path');
      return extra;
    });
}
