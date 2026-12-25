import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { attachCommand, boxExecFor, createBox, listBoxes, removeBox, shq } from '@tarfa/box/boxes';
import { loadConfig } from '@tarfa/box/config';
import { parseBoxName } from '@tarfa/box/name';
import { BOX_IMAGE } from '@tarfa/box/container-args';
import { NodeShell } from '@tarfa/box/infrastructure/node-shell';
import type { Shell, ShellOptions, ShellResult } from '@tarfa/box/ports/shell';
import { saveSessions } from '@tarfa/box/sessions';
import { loadRole, ROLES_DIR } from '@tarfa/box/role';
import { loadRecipes, recipeFor, recipeImage, RECIPES_DIR, runSeed, type Recipe } from '@tarfa/box/recipe';
import { fetchOut, hostEnv, NoNewCommitsError, printable, pushIn, SAFE_CONFIG, type Extra } from '@tarfa/box/transfer';
import { boxPaths, guestExec, sshArgs, vmStatus, type GuestTarget } from '@tarfa/box/vm';
import type { BoxBackend, BoxChannelStream, BoxCollectResult, BoxLaunch } from '../ports/box-backend-port';
import { childEnv } from './child-env';
import { boxAttachProxyArgv } from './box-attach-proxy-argv';
import { BOX_CHANNEL_SCRIPT } from './box-channel-script';
import { BOX_SEND_ID } from '../application/box-channel-rules';

const SSH_FAILED = 255;
// Asked at agent startup: a wedged systemctl must not hold the agent up.
const PROBE_TIMEOUT_MS = 5000;
// The quick ssh steps (git status, docker rm, image inspect, ls), so a wedged VM cannot hold a
// close or a spawn for guestExec's 10 minutes. Never the bundle fetch, which a large history can
// make slow: it keeps only guestExec's 10-minute bound.
const SHORT_STEP_TIMEOUT_MS = 60_000;
const CHANNEL_DIR = '~/.tarfa-box';
const MAX_REASON_CHARS = 200;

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
  return error instanceof Error && safe === text ? error : new Error(safe);
}

export interface TarfaBoxBackendOptions {
  target: GuestTarget;
  shell?: Shell;
  recipesDir?: string;
  rolesDir?: string;
  probeTimeoutMs?: number;
  shortStepTimeoutMs?: number;
  spawn?: typeof nodeSpawn;
}

export class TarfaBoxBackend implements BoxBackend {
  private readonly shell: Shell;
  // `shell` with every timeout capped at the short step's.
  private readonly quick: Shell;
  private readonly target: GuestTarget;
  private readonly recipesDir: string;
  private readonly rolesDir: string;
  private readonly probeTimeoutMs: number;
  private readonly spawn: typeof nodeSpawn;

  constructor(opts: TarfaBoxBackendOptions) {
    this.shell = new ChildEnvShell(opts.shell ?? new NodeShell());
    this.target = opts.target;
    this.recipesDir = opts.recipesDir ?? RECIPES_DIR;
    this.rolesDir = opts.rolesDir ?? ROLES_DIR;
    this.probeTimeoutMs = opts.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
    this.spawn = opts.spawn ?? nodeSpawn;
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
    const role = recipe?.role === undefined ? undefined : loadRole(recipe.role, this.rolesDir).name;
    await this.requireImage(recipe);
    await createBox(this.shell, this.target, { name, memMiB: recipe?.memMiB, cpus: recipe?.cpus, image: recipe && recipeImage(recipe), role });
    try {
      await this.installChannel(name);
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
      await this.saveSessions(name, this.shell);
    } catch (error) {
      return { fetched, removed: false, error: `${clean(error).message} (pnpm box rm ${name} --discard-sessions removes it without saving)` };
    }
    try {
      await removeBox(this.quick, this.target, name);
      return { fetched, removed: true };
    } catch (error) {
      return { fetched, removed: false, error: clean(error).message };
    }
  }

  async installChannel(name: string): Promise<void> {
    const script = `${CHANNEL_DIR}/channel.cjs`;
    const cmd = `mkdir -p ${CHANNEL_DIR} && cat > ${script}.new && mv ${script}.new ${script} && node ${script} install < ${script}`;
    const result = await boxExecFor(this.quick, this.target, name).run(cmd, Buffer.from(BOX_CHANNEL_SCRIPT), { login: false });
    if (result.code !== 0) throw new Error(`installing the box channel failed (exit ${result.code}): ${printable(result.stderr, MAX_REASON_CHARS)}`);
  }

  readChannel(name: string, from: number | 'end'): BoxChannelStream {
    const remote = ['sudo', 'docker', 'exec', '-i', '-u', 'agent', `box-${parseBoxName(name)}`, 'node', '/home/agent/.tarfa-box/channel.cjs', 'read', String(from)].map(shq).join(' ');
    // stdin stays open for the stream's life: the in-box reader exits when it closes, so a dead host takes it along.
    const child = this.spawn('ssh', [...sshArgs(this.target, 5), '-o', 'ServerAliveInterval=10', '--', remote], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: childEnv(),
    });
    const enders: Array<() => void> = [];
    let ended = false;
    let stopped = false;
    const end = () => {
      if (ended) return;
      ended = true;
      for (const cb of enders) cb();
    };
    // A failed spawn or a dead ssh surfaces as 'error' (and EPIPE on the kept-open stdin): end the stream, never crash the agent.
    child.on('error', end);
    child.once('close', end);
    child.stdin.on('error', () => undefined);
    return {
      onData: (cb) => child.stdout.on('data', cb),
      onEnd: (cb) => {
        if (ended) cb();
        else enders.push(cb);
      },
      pause: () => child.stdout.pause(),
      resume: () => child.stdout.resume(),
      stop: () => {
        if (stopped) return;
        stopped = true;
        child.stdin.end();
        // A paused stdout left open would hold the pipe after ssh is gone.
        child.stdout.destroy();
        child.kill();
      },
    };
  }

  async deliverInto(name: string, frame: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const noAnswer = { ok: false, reason: 'the box gave no answer' } as const;
    const result = await boxExecFor(this.quick, this.target, name)
      .run(`node ${CHANNEL_DIR}/channel.cjs deliver`, Buffer.from(frame), { login: false, maxStdoutBytes: 65_536 })
      .catch(() => undefined);
    if (result === undefined || result.code !== 0) return noAnswer;
    try {
      const answer: unknown = JSON.parse(result.stdout.toString('utf8').split('\n')[0] ?? '');
      if (typeof answer !== 'object' || answer === null) return noAnswer;
      const { ok, reason } = answer as { ok?: unknown; reason?: unknown };
      if (ok === true) return { ok: true };
      return { ok: false, reason: printable(typeof reason === 'string' ? reason : 'refused', MAX_REASON_CHARS) };
    } catch {
      return noAnswer;
    }
  }

  async replyInto(name: string, id: string, result: string): Promise<void> {
    if (!BOX_SEND_ID.test(id)) throw new Error('reply id is not 16 hex characters');
    const reply =
      result === 'delivered'
        ? { result: 'delivered' }
        : result.startsWith('asked: ')
          ? { result: 'asked', message: printable(result.slice('asked: '.length), MAX_REASON_CHARS) }
          : { result: 'refused', reason: printable(result.replace(/^refused: /, ''), MAX_REASON_CHARS) };
    const file = `${CHANNEL_DIR}/replies/${id}.json`;
    const out = await boxExecFor(this.quick, this.target, name).run(`mkdir -p ${CHANNEL_DIR}/replies && cat > ${file}`, Buffer.from(JSON.stringify(reply)), { login: false });
    if (out.code !== 0) throw new Error(`replying into the box failed (exit ${out.code}): ${out.stderr.trim()}`);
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

  // Kept for a later read of what the box did (mistakes, prompt injection, exfiltration).
  private saveSessions(name: string, shell: Shell): Promise<string | undefined> {
    return saveSessions(shell, boxExecFor(shell, this.target, name), name, { dir: this.target.paths.sessionsDir });
  }

  /** Best-effort and short on the sessions: it removes a box that failed to start, which must not run on unseen. */
  async remove(name: string): Promise<void> {
    await this.saveSessions(name, this.quick).catch(() => undefined);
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
