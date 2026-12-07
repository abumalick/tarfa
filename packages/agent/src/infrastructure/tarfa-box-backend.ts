import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { attachCommand, boxExecFor, createBox, listBoxes, removeBox, shq } from '@tarfa/box/boxes';
import { loadConfig } from '@tarfa/box/config';
import { BOX_IMAGE } from '@tarfa/box/container-args';
import { NodeShell } from '@tarfa/box/infrastructure/node-shell';
import type { Shell, ShellOptions, ShellResult } from '@tarfa/box/ports/shell';
import { loadRecipes, recipeFor, recipeImage, RECIPES_DIR, runSeed, type Recipe } from '@tarfa/box/recipe';
import { fetchOut, hostEnv, NoNewCommitsError, printable, pushIn, SAFE_CONFIG, type Extra } from '@tarfa/box/transfer';
import { boxPaths, guestExec, vmStatus, type GuestTarget } from '@tarfa/box/vm';
import type { BoxBackend, BoxCollectResult, BoxLaunch } from '../ports/box-backend-port';
import { childEnv } from './child-env';
import { boxAttachProxyArgv } from './box-attach-proxy-argv';

const SSH_FAILED = 255;
// Asked at agent startup: a wedged systemctl must not hold the agent up.
const PROBE_TIMEOUT_MS = 5000;
// The quick ssh steps (git status, docker rm, image inspect, ls), so a wedged VM cannot hold a
// close or a spawn for guestExec's 10 minutes. Never the bundle fetch, which a large history can
// make slow: it keeps only guestExec's 10-minute bound.
const SHORT_STEP_TIMEOUT_MS = 60_000;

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

// What the box prints reaches the workspace log, `tarfa close` and the phone: never a terminal escape.
function clean(error: unknown): Error {
  const text = message(error);
  const safe = printable(text);
  return error instanceof Error && safe === text ? error : new Error(safe, { cause: error });
}

export interface TarfaBoxBackendOptions {
  target: GuestTarget;
  shell?: Shell;
  recipesDir?: string;
  probeTimeoutMs?: number;
  shortStepTimeoutMs?: number;
}

export class TarfaBoxBackend implements BoxBackend {
  private readonly shell: Shell;
  // `shell` with every timeout capped at the short step's.
  private readonly quick: Shell;
  private readonly target: GuestTarget;
  private readonly recipesDir: string;
  private readonly probeTimeoutMs: number;

  constructor(opts: TarfaBoxBackendOptions) {
    this.shell = new ChildEnvShell(opts.shell ?? new NodeShell());
    this.target = opts.target;
    this.recipesDir = opts.recipesDir ?? RECIPES_DIR;
    this.probeTimeoutMs = opts.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
    const short = opts.shortStepTimeoutMs ?? SHORT_STEP_TIMEOUT_MS;
    this.quick = { run: (cmd, args, o = {}) => this.shell.run(cmd, args, { ...o, timeoutMs: Math.min(o.timeoutMs ?? short, short) }) };
  }

  async available(): Promise<boolean> {
    if (!existsSync(this.target.paths.stateDir)) return false;
    const ms = this.probeTimeoutMs;
    const bounded: Shell = { run: (cmd, args, opts = {}) => this.shell.run(cmd, args, { timeoutMs: ms, ...opts }) };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    });
    try {
      return await Promise.race([vmStatus(bounded).then((status) => status.active), timedOut]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async start(name: string, projectPath: string, launch: BoxLaunch, extras: Extra[]): Promise<void> {
    await this.startBox(name, projectPath, launch, extras).catch((error: unknown) => {
      throw clean(error);
    });
  }

  private async startBox(name: string, projectPath: string, launch: BoxLaunch, extras: Extra[]): Promise<void> {
    const recipe = recipeFor(projectPath, loadRecipes(this.recipesDir), childEnv(hostEnv()));
    await this.requireImage(recipe);
    await createBox(this.shell, this.target, { name, memMiB: recipe?.memMiB, cpus: recipe?.cpus, image: recipe && recipeImage(recipe) });
    try {
      const seeded = recipe ? await runSeed(this.shell, recipe, projectPath, childEnv()) : [];
      const notes = recipe?.notes === undefined ? launch.notes : await readFile(recipe.notes, 'utf8');
      await pushIn(this.shell, boxExecFor(this.shell, this.target, name), projectPath, name, 'HEAD', [...extras, ...seeded], {
        launch: { ...launch, notes },
      });
    } catch (error) {
      const removal = await removeBox(this.quick, this.target, name).then(
        () => undefined,
        (removeError: unknown) => removeError,
      );
      if (removal === undefined) throw error;
      throw new Error(`${message(error)}; removing box ${name} also failed: ${message(removal)}`, { cause: error });
    }
  }

  attachArgv(name: string): string[] {
    return attachCommand(this.target, name);
  }

  attachProxyArgv(): string[] {
    return boxAttachProxyArgv();
  }

  async collect(name: string, projectPath: string): Promise<BoxCollectResult> {
    const box = boxExecFor(this.shell, this.target, name);
    let fetched = 0;
    try {
      fetched = (await fetchOut(this.shell, box, projectPath, name)).commits;
    } catch (error) {
      if (!(error instanceof NoNewCommitsError)) return { fetched: 0, removed: false, error: clean(error).message };
    }
    // The fetch takes HEAD's commits only: changes never committed, a stash or another branch stay in the box for whoever wants them.
    const unfetched = await this.unfetchedWork(name).catch((error: unknown) => clean(error));
    if (unfetched instanceof Error) return { fetched, removed: false, error: unfetched.message };
    if (unfetched) return { fetched, removed: false, kept: 'dirty' };
    try {
      await removeBox(this.quick, this.target, name);
      return { fetched, removed: true };
    } catch (error) {
      return { fetched, removed: false, error: clean(error).message };
    }
  }

  private async unfetchedWork(name: string): Promise<boolean> {
    const box = boxExecFor(this.quick, this.target, name);
    const status = await box.run('git -c status.showUntrackedFiles=normal status --porcelain', undefined, { login: false });
    if (status.code !== 0) throw new Error(`git status failed in the box (exit ${status.code}): ${status.stderr}`);
    if (status.stdout.toString('utf8').trim() !== '') return true;
    const refs = await box.run('git rev-list --count --all --not HEAD', undefined, { login: false });
    const count = refs.stdout.toString('utf8').trim();
    if (refs.code !== 0 || !/^\d+$/.test(count)) throw new Error(`git rev-list failed in the box (exit ${refs.code}): ${refs.stderr}`);
    return count !== '0';
  }

  async list(): Promise<string[]> {
    return (await listBoxes(this.quick, this.target)).map((box) => box.name);
  }

  async branches(projectPath: string): Promise<string[]> {
    const args = ['-C', projectPath, ...SAFE_CONFIG, 'for-each-ref', '--format=%(refname:lstrip=3)', 'refs/heads/box/'];
    const result = await this.shell.run('git', args, { env: hostEnv(), timeoutMs: this.probeTimeoutMs });
    if (result.code !== 0) throw new Error(`listing the box branches of ${projectPath} failed: ${result.stderr.trim()}`);
    return result.stdout.toString('utf8').split('\n').filter((name) => name !== '');
  }

  async remove(name: string): Promise<void> {
    await removeBox(this.quick, this.target, name).catch((error: unknown) => {
      throw clean(error);
    });
  }

  private async requireImage(recipe: Recipe | undefined): Promise<void> {
    const image = recipe ? recipeImage(recipe) : BOX_IMAGE;
    const inspect = await guestExec(this.quick, this.target, `sudo ${['docker', 'image', 'inspect', '--format', '{{.Id}}', image].map(shq).join(' ')}`);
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
