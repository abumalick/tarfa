import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { attachCommand, boxExecFor, createBox, listBoxes, removeBox, shq } from '@tarfa/box/boxes';
import { loadConfig } from '@tarfa/box/config';
import { BOX_IMAGE } from '@tarfa/box/container-args';
import { NodeShell } from '@tarfa/box/infrastructure/node-shell';
import type { Shell, ShellOptions, ShellResult } from '@tarfa/box/ports/shell';
import { loadRecipes, recipeFor, recipeImage, RECIPES_DIR, runSeed, type Recipe } from '@tarfa/box/recipe';
import { fetchOut, hostEnv, pushIn, type Extra } from '@tarfa/box/transfer';
import { boxPaths, guestExec, vmStatus, type GuestTarget } from '@tarfa/box/vm';
import type { BoxBackend, BoxLaunch } from '../ports/box-backend-port';
import { childEnv } from './child-env';

const SSH_FAILED = 255;

/** Gives every command @tarfa/box runs the agent's child environment, whatever env it asked for. */
class ChildEnvShell implements Shell {
  constructor(private readonly inner: Shell) {}

  run(cmd: string, args: readonly string[], opts: ShellOptions = {}): Promise<ShellResult> {
    return this.inner.run(cmd, args, { ...opts, env: childEnv(opts.env ?? process.env) });
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface TarfaBoxBackendOptions {
  target: GuestTarget;
  shell?: Shell;
  recipesDir?: string;
}

export class TarfaBoxBackend implements BoxBackend {
  private readonly shell: Shell;
  private readonly target: GuestTarget;
  private readonly recipesDir: string;

  constructor(opts: TarfaBoxBackendOptions) {
    this.shell = new ChildEnvShell(opts.shell ?? new NodeShell());
    this.target = opts.target;
    this.recipesDir = opts.recipesDir ?? RECIPES_DIR;
  }

  async available(): Promise<boolean> {
    if (!existsSync(this.target.paths.stateDir)) return false;
    try {
      return (await vmStatus(this.shell)).active;
    } catch {
      return false;
    }
  }

  recipeFor(projectPath: string): Recipe | undefined {
    return recipeFor(projectPath, loadRecipes(this.recipesDir), childEnv(hostEnv()));
  }

  async start(name: string, projectPath: string, launch: BoxLaunch, extras: Extra[]): Promise<void> {
    const recipe = this.recipeFor(projectPath);
    await this.requireImage(recipe);
    await createBox(this.shell, this.target, { name, memMiB: recipe?.memMiB, cpus: recipe?.cpus, image: recipe && recipeImage(recipe) });
    try {
      const seeded = recipe ? await runSeed(this.shell, recipe, projectPath, childEnv()) : [];
      const notes = recipe?.notes === undefined ? launch.notes : await readFile(recipe.notes, 'utf8');
      await pushIn(this.shell, boxExecFor(this.shell, this.target, name), projectPath, name, 'HEAD', [...extras, ...seeded], {
        launch: { ...launch, notes },
      });
    } catch (error) {
      // The caller learns why the start failed; a box left behind shows in `pnpm box ls`.
      await removeBox(this.shell, this.target, name).catch(() => undefined);
      throw error;
    }
  }

  attachArgv(name: string): string[] {
    return attachCommand(this.target, name);
  }

  async collect(name: string, projectPath: string): Promise<{ fetched: number; removed: boolean; error?: string }> {
    let fetched: number;
    try {
      fetched = (await fetchOut(this.shell, boxExecFor(this.shell, this.target, name), projectPath, name)).commits;
    } catch (error) {
      return { fetched: 0, removed: false, error: message(error) };
    }
    try {
      await removeBox(this.shell, this.target, name);
      return { fetched, removed: true };
    } catch (error) {
      return { fetched, removed: false, error: message(error) };
    }
  }

  async list(): Promise<string[]> {
    return (await listBoxes(this.shell, this.target)).map((box) => box.name);
  }

  private async requireImage(recipe: Recipe | undefined): Promise<void> {
    const image = recipe ? recipeImage(recipe) : BOX_IMAGE;
    const inspect = await guestExec(this.shell, this.target, `sudo ${['docker', 'image', 'inspect', '--format', '{{.Id}}', image].map(shq).join(' ')}`);
    if (inspect.code === 0) return;
    if (inspect.code === SSH_FAILED || !inspect.stderr.includes('No such image')) {
      throw new Error(`checking for image ${image} failed (exit ${inspect.code}): ${inspect.stderr.trim()}`);
    }
    const build = image === BOX_IMAGE ? 'pnpm box image build' : `pnpm box image build --recipe ${recipe!.name}`;
    throw new Error(`image ${image} is not built: run ${build}`);
  }
}

/** The backend for this user's box VM, at the ssh port its config names. */
export async function createTarfaBoxBackend(): Promise<TarfaBoxBackend> {
  return new TarfaBoxBackend({ target: { paths: boxPaths(), sshPort: (await loadConfig()).sshPort } });
}
