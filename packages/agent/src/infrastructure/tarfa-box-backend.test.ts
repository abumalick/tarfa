import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Shell, ShellOptions, ShellResult } from '@tarfa/box/ports/shell';
import { boxPaths, type GuestTarget } from '@tarfa/box/vm';
import { boxRole } from '@tarfa/box/role';
import { NodeShell } from '@tarfa/box/infrastructure/node-shell';
import { TarfaBoxBackend } from './tarfa-box-backend';
import { BOX_CHANNEL_SCRIPT } from './box-channel-script';

type Call = { cmd: string; args: readonly string[]; env?: ShellOptions['env']; timeoutMs?: number; input?: Buffer };
type Reply = Partial<ShellResult> & { stdout?: Buffer };

class FakeShell implements Shell {
  calls: Call[] = [];
  constructor(private readonly respond: (cmd: string, args: readonly string[]) => Reply | undefined = () => undefined) {}

  async run(cmd: string, args: readonly string[], opts: ShellOptions = {}): Promise<ShellResult> {
    this.calls.push({ cmd, args, env: opts.env, timeoutMs: opts.timeoutMs, input: opts.input });
    return { code: 0, stdout: Buffer.alloc(0), stderr: '', ...this.respond(cmd, args) };
  }

  guestCmds(): string[] {
    return this.calls.filter((c) => c.cmd === 'ssh').map((c) => c.args.at(-1)!);
  }
}

const guest = (args: readonly string[]) => args.at(-1)!;
// A removal ends with the box, then its network.
const REMOVAL = [expect.stringContaining("'docker' 'rm' '-f' '-v' 'box-feat-1'"), expect.stringContaining("'docker' 'network' 'rm' 'box-feat-1'")];
const isRmCmd = (cmd: string) => cmd.includes("'docker' 'rm'");
const noSuchImage = (args: readonly string[]): Reply | undefined =>
  guest(args).includes("'image' 'inspect'") ? { code: 1, stderr: 'Error: No such image: x' } : undefined;

let tmp: string;
let project: string;
let recipesDir: string;
let rolesDir: string;
let target: GuestTarget;

function git(dir: string, ...args: string[]): Buffer {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], {
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
}

/** Host commands run for real; the guest (ssh) is faked. */
class HostShell extends FakeShell {
  private readonly real = new NodeShell();
  override async run(cmd: string, args: readonly string[], opts: ShellOptions = {}): Promise<ShellResult> {
    if (cmd === 'ssh') return super.run(cmd, args, opts);
    this.calls.push({ cmd, args, env: opts.env });
    return this.real.run(cmd, args, opts);
  }
}

/** Records a base for box feat-1 in the project and returns a bundle of one commit on top of it. */
async function boxCommitBundle(): Promise<Buffer> {
  const base = git(project, 'rev-parse', 'HEAD').toString().trim();
  git(project, 'update-ref', 'refs/box-base/feat-1', base);
  const inBox = join(tmp, 'in-box');
  git(tmp, 'clone', '-q', project, inBox);
  git(inBox, 'commit', '-q', '--allow-empty', '-m', 'from the box');
  return git(inBox, 'bundle', 'create', '-', 'HEAD', `^${base}`);
}

async function writeRecipe(fields: Record<string, unknown>, files: Record<string, string> = {}): Promise<void> {
  const dir = join(recipesDir, 'acme');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'recipe.json'), JSON.stringify({ project, ...fields }));
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text, { mode: 0o755 });
}

function backend(shell: Shell): TarfaBoxBackend {
  return new TarfaBoxBackend({ target, shell, recipesDir, rolesDir });
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'tarfa-box-backend-'));
  project = join(tmp, 'acme');
  await mkdir(project);
  git(project, 'init', '-q', '-b', 'main');
  git(project, 'commit', '-q', '--allow-empty', '-m', 'a');
  recipesDir = join(tmp, 'recipes');
  rolesDir = join(tmp, 'roles');
  target = { paths: boxPaths(join(tmp, 'state')), sshPort: 47122 };
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(tmp, { recursive: true, force: true });
});

describe('TarfaBoxBackend.start', () => {
  it('refuses a recipe image the VM has not built, before creating anything', async () => {
    await writeRecipe({ dockerfile: 'Dockerfile' }, { Dockerfile: 'FROM tarfa-box-agent\n' });
    const shell = new FakeShell((_cmd, args) => noSuchImage(args));
    await expect(backend(shell).start('feat-1', project, { brief: 'b', model: 'm', name: 'n' }, [])).rejects.toThrow(
      new Error('image tarfa-box-recipe-acme is not built: run pnpm box image build --recipe acme'),
    );
    expect(shell.guestCmds().some((c) => c.includes("'docker' 'run'") || c.includes("'docker' 'ps'"))).toBe(false);
  });

  it('names the base image for a project without a recipe', async () => {
    const shell = new FakeShell((_cmd, args) => noSuchImage(args));
    await expect(backend(shell).start('feat-1', project, { brief: 'b', model: 'm', name: 'n' }, [])).rejects.toThrow(
      new Error('image tarfa-box-agent is not built: run pnpm box image build'),
    );
  });

  it('does not take an unreachable VM for a missing image', async () => {
    const shell = new FakeShell((_cmd, args) => (guest(args).includes("'image' 'inspect'") ? { code: 255, stderr: 'Connection refused' } : undefined));
    await expect(backend(shell).start('feat-1', project, { brief: 'b', model: 'm', name: 'n' }, [])).rejects.toThrow(/Connection refused/);
    expect(shell.guestCmds().some((c) => c.includes("'docker' 'run'"))).toBe(false);
  });

  it('removes the box and rethrows when the push fails', async () => {
    const shell = new FakeShell((cmd, args) => {
      if (cmd === 'git') return { code: 128, stderr: 'fatal: bad revision' };
      if (cmd === 'ssh' && guest(args).includes('.git ]')) return { stdout: Buffer.from('none\n') };
      return undefined;
    });
    await expect(backend(shell).start('feat-1', project, { brief: 'b', model: 'm', name: 'n' }, [])).rejects.toThrow('resolving the base failed');
    const cmds = shell.guestCmds();
    expect(cmds.findIndex((c) => c.includes("'docker' 'run'"))).toBeGreaterThan(-1);
    expect(cmds.slice(-2)).toEqual(REMOVAL);
  });

  it('says so when removing the box also fails', async () => {
    const shell = new FakeShell((cmd, args) => {
      if (cmd === 'git') return { code: 128, stderr: 'fatal: bad revision' };
      if (cmd === 'ssh' && guest(args).includes('.git ]')) return { stdout: Buffer.from('none\n') };
      if (cmd === 'ssh' && guest(args).includes("'docker' 'rm'")) return { code: 1, stderr: 'daemon gone' };
      return undefined;
    });
    await expect(backend(shell).start('feat-1', project, { brief: 'b', model: 'm', name: 'n' }, [])).rejects.toThrow(
      /^resolving the base failed: .*; removing box feat-1 also failed: docker rm failed \(exit 1\): daemon gone$/,
    );
  });

  it('keeps a box of the same name that another create made after the name check', async () => {
    const shell = new FakeShell((_cmd, args) =>
      guest(args).includes("'docker' 'run'") ? { code: 125, stderr: 'Conflict. The container name "/box-feat-1" is already in use by container "0123".' } : undefined,
    );
    await expect(backend(shell).start('feat-1', project, { brief: 'b', model: 'm', name: 'n' }, [])).rejects.toThrow('box feat-1 already exists');
    expect(shell.guestCmds().some((c) => c.includes("'docker' 'rm'"))).toBe(false);
  });

  it('keeps an existing box of the same name when creating fails', async () => {
    const shell = new FakeShell((_cmd, args) => (guest(args).includes("'docker' 'ps'") ? { stdout: Buffer.from('box-feat-1\n') } : undefined));
    await expect(backend(shell).start('feat-1', project, { brief: 'b', model: 'm', name: 'n' }, [])).rejects.toThrow('box feat-1 already exists');
    expect(shell.guestCmds().some((c) => c.includes("'docker' 'rm'"))).toBe(false);
  });

  it('creates the box with the recipe image and limits, and runs the seed', async () => {
    await writeRecipe({ dockerfile: 'Dockerfile', seed: 'seed.sh', mem: '4g', cpus: 3 }, { Dockerfile: 'FROM x\n', 'seed.sh': '#!/bin/sh\n' });
    const shell = new FakeShell((cmd, args) => {
      if (cmd === 'git') return { code: 128, stderr: 'stop here' };
      if (cmd === 'ssh' && guest(args).includes('.git ]')) return { stdout: Buffer.from('none\n') };
      return undefined;
    });
    await expect(backend(shell).start('feat-1', project, { brief: 'b', model: 'm', name: 'n' }, [])).rejects.toThrow('stop here');
    const run = shell.guestCmds().find((c) => c.includes("'docker' 'run'"))!;
    expect(run).toContain("'tarfa-box-recipe-acme'");
    expect(run).toContain("'4096m'");
    expect(run).toContain("'3'");
    expect(shell.calls.some((c) => c.cmd === join(recipesDir, 'acme', 'seed.sh'))).toBe(true);
  });

  it("records the recipe's role for the box while it runs, and drops it with the box", async () => {
    await mkdir(join(rolesDir, 'dev'), { recursive: true });
    await writeFile(join(rolesDir, 'dev', 'role.json'), '{"allow":["example.com"]}');
    await writeRecipe({ role: 'dev' });
    let whileRunning: string | undefined;
    const shell = new FakeShell((cmd, args) => {
      if (cmd === 'git') {
        whileRunning = boxRole(target.paths.boxRolesDir, 'feat-1');
        return { code: 128, stderr: 'stop here' };
      }
      if (cmd === 'ssh' && guest(args).includes('.git ]')) return { stdout: Buffer.from('none\n') };
      return undefined;
    });
    await expect(backend(shell).start('feat-1', project, { brief: 'b', model: 'm', name: 'n' }, [])).rejects.toThrow('stop here');
    expect(whileRunning).toBe('dev');
    expect(boxRole(target.paths.boxRolesDir, 'feat-1')).toBeUndefined();
  });

  it('refuses a recipe naming a role that does not exist, before creating anything', async () => {
    await writeRecipe({ role: 'nope' });
    const shell = new FakeShell();
    await expect(backend(shell).start('feat-1', project, { brief: 'b', model: 'm', name: 'n' }, [])).rejects.toThrow('no role "nope"');
    expect(shell.guestCmds()).toEqual([]);
  });

  it('gives no spawned process a TARFA_ variable', async () => {
    vi.stubEnv('TARFA_X', 'secret');
    // recipeFor runs git itself, outside the Shell: catch its env with a git that records it.
    const bin = join(tmp, 'bin');
    await mkdir(bin);
    const log = join(tmp, 'git-env.log');
    const realGit = execFileSync('sh', ['-c', 'command -v git']).toString().trim();
    await writeFile(join(bin, 'git'), `#!/bin/sh\necho "TARFA_X=$TARFA_X" >> ${log}\nexec ${realGit} "$@"\n`);
    await chmod(join(bin, 'git'), 0o755);
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    await writeRecipe({ seed: 'seed.sh' }, { 'seed.sh': '#!/bin/sh\n' });
    await mkdir(target.paths.stateDir, { recursive: true });

    const shell = new FakeShell((cmd, args) => {
      if (cmd === 'git') return { code: 128, stderr: 'stop here' };
      if (cmd === 'ssh' && guest(args).includes('.git ]')) return { stdout: Buffer.from('none\n') };
      if (cmd === 'systemctl') return { stdout: Buffer.from('ActiveState=active\nMainPID=0\n') };
      return undefined;
    });
    const box = backend(shell);
    await box.available();
    await expect(box.start('feat-1', project, { brief: 'b', model: 'm', name: 'n' }, [])).rejects.toThrow('stop here');
    await box.collect('feat-1', project);

    for (const cmd of ['ssh', 'git', 'systemctl', join(recipesDir, 'acme', 'seed.sh')]) {
      expect(shell.calls.some((c) => c.cmd === cmd), cmd).toBe(true);
    }
    for (const call of shell.calls) {
      expect(call.env, call.cmd).toBeDefined();
      expect(Object.keys(call.env!).filter((key) => key.startsWith('TARFA_')), call.cmd).toEqual([]);
    }
    const gitEnv = (await readFile(log, 'utf8')).trim().split('\n');
    expect(gitEnv.length).toBeGreaterThan(0);
    expect(new Set(gitEnv)).toEqual(new Set(['TARFA_X=']));
  });
});

describe('TarfaBoxBackend.collect', () => {
  const isBundle = (args: readonly string[]) => guest(args).includes('git bundle create');
  const isStatus = (args: readonly string[]) => guest(args).includes('status --porcelain');
  const isStatusCmd = (c: string) => c.includes('status --porcelain');
  const isRevList = (args: readonly string[]) => guest(args).includes('rev-list --count --all --not HEAD');
  const isRm = (args: readonly string[]) => guest(args).includes("'docker' 'rm'");
  const isSave = (args: readonly string[]) => guest(args).includes('tar -czf -');
  // A box with nothing beyond HEAD and no Claude session, unless `reply` says otherwise.
  const inBox = (reply: (args: readonly string[]) => Reply | undefined = () => undefined) => (_cmd: string, args: readonly string[]) =>
    reply(args) ?? (isRevList(args) ? { stdout: Buffer.from('0\n') } : isSave(args) ? { code: 3 } : undefined);
  const sessionsTgz = () => execFileSync('tar', ['-czf', '-', '-C', tmp, 'acme']);
  const savedSessions = () => readdir(join(tmp, 'state', 'sessions')).catch(() => []);

  it("saves the box's Claude sessions, then removes it", async () => {
    const bundle = await boxCommitBundle();
    const tgz = sessionsTgz();
    const shell = new HostShell(inBox((args) => (isBundle(args) ? { stdout: bundle } : isSave(args) ? { stdout: tgz } : undefined)));
    expect(await backend(shell).collect('feat-1', project)).toEqual({ fetched: 1, removed: true });
    expect(await savedSessions()).toEqual([expect.stringMatching(/^feat-1-\d{8}T\d{6}Z\.tar\.gz$/)]);
    const cmds = shell.guestCmds();
    const at = (match: (c: string) => boolean) => cmds.findIndex(match);
    expect(at((c) => c.includes('tar -czf -'))).toBeGreaterThan(at((c) => c.includes('rev-list --count --all --not HEAD')));
    expect(at(isRmCmd)).toBe(cmds.length - 2);
  });

  it("keeps the box when saving its Claude sessions fails", async () => {
    const bundle = await boxCommitBundle();
    const shell = new HostShell(inBox((args) => (isBundle(args) ? { stdout: bundle } : isSave(args) ? { code: 2, stderr: 'tar: disk full' } : undefined)));
    expect(await backend(shell).collect('feat-1', project)).toEqual({
      fetched: 1,
      removed: false,
      error: "saving the box's Claude sessions failed (exit 2): tar: disk full (pnpm box rm feat-1 --discard-sessions removes it without saving)",
    });
    expect(shell.guestCmds().some(isRmCmd)).toBe(false);
  });

  it("does not save the sessions of a box it keeps for its work", async () => {
    const bundle = await boxCommitBundle();
    const shell = new HostShell(inBox((args) => (isBundle(args) ? { stdout: bundle } : isStatus(args) ? { stdout: Buffer.from('?? notes.txt\n') } : undefined)));
    await backend(shell).collect('feat-1', project);
    expect(shell.guestCmds().some((c) => c.includes('tar -czf -'))).toBe(false);
  });

  it('fetches the commits, then removes the box', async () => {
    const bundle = await boxCommitBundle();
    const shell = new HostShell(inBox((args) => (isBundle(args) ? { stdout: bundle } : undefined)));
    expect(await backend(shell).collect('feat-1', project)).toEqual({ fetched: 1, removed: true });
    expect(shell.guestCmds().slice(-2)).toEqual(REMOVAL);
    expect(git(project, 'log', '-1', '--format=%s', 'box/feat-1').toString().trim()).toBe('from the box');
  });

  it('keeps the count and says why when the fetch worked but removing failed', async () => {
    const bundle = await boxCommitBundle();
    const shell = new HostShell(inBox((args) => (isBundle(args) ? { stdout: bundle } : isRm(args) ? { code: 1, stderr: 'daemon gone' } : undefined)));
    expect(await backend(shell).collect('feat-1', project)).toEqual({ fetched: 1, removed: false, error: 'docker rm failed (exit 1): daemon gone' });
  });

  it('fetches, then keeps a box whose work tree still has changes', async () => {
    const bundle = await boxCommitBundle();
    const shell = new HostShell(inBox((args) => (isBundle(args) ? { stdout: bundle } : isStatus(args) ? { stdout: Buffer.from('?? notes.txt\n') } : undefined)));
    expect(await backend(shell).collect('feat-1', project)).toEqual({ fetched: 1, removed: false, kept: 'dirty' });
    expect(shell.guestCmds().find(isStatusCmd)).toContain('git -c status.showUntrackedFiles=normal status --porcelain');
    expect(shell.guestCmds().some(isRmCmd)).toBe(false);
  });

  it('fetches, then keeps a box with a stash or a branch HEAD does not reach', async () => {
    const bundle = await boxCommitBundle();
    const shell = new HostShell(inBox((args) => (isBundle(args) ? { stdout: bundle } : isRevList(args) ? { stdout: Buffer.from('2\n') } : undefined)));
    expect(await backend(shell).collect('feat-1', project)).toEqual({ fetched: 1, removed: false, kept: 'dirty' });
    expect(shell.guestCmds().some(isRmCmd)).toBe(false);
  });

  it('fetches, checks, then removes a clean box', async () => {
    const bundle = await boxCommitBundle();
    const shell = new HostShell(inBox((args) => (isBundle(args) ? { stdout: bundle } : undefined)));
    expect(await backend(shell).collect('feat-1', project)).toEqual({ fetched: 1, removed: true });
    const cmds = shell.guestCmds();
    const at = (match: (c: string) => boolean) => cmds.findIndex(match);
    expect(at(isStatusCmd)).toBeGreaterThan(at((c) => c.includes('git bundle create')));
    expect(at((c) => c.includes('rev-list --count --all --not HEAD'))).toBeGreaterThan(at(isStatusCmd));
    expect(at(isRmCmd)).toBe(cmds.length - 2);
  });

  it('fetches, then keeps the box when git status fails in it', async () => {
    const bundle = await boxCommitBundle();
    const shell = new HostShell(inBox((args) => (isBundle(args) ? { stdout: bundle } : isStatus(args) ? { code: 128, stderr: 'fatal: bad index' } : undefined)));
    expect(await backend(shell).collect('feat-1', project)).toEqual({ fetched: 1, removed: false, error: 'git status failed in the box (exit 128): fatal: bad index' });
    expect(shell.guestCmds().some(isRmCmd)).toBe(false);
  });

  it('keeps the box when counting the other refs fails or answers no number', async () => {
    await boxCommitBundle();
    for (const reply of [{ code: 128, stderr: 'fatal: bad object' }, { stdout: Buffer.from('nonsense\n') }]) {
      const shell = new HostShell(inBox((args) => (isBundle(args) ? { code: 3 } : isRevList(args) ? reply : undefined)));
      const result = await backend(shell).collect('feat-1', project);
      expect(result).toMatchObject({ fetched: 0, removed: false, error: expect.stringMatching(/^git rev-list failed in the box/) });
      expect(shell.guestCmds().some(isRmCmd)).toBe(false);
    }
  });

  // The error reaches the workspace log, `tarfa close` and the phone.
  it('strips terminal escapes from what the box prints', async () => {
    await boxCommitBundle();
    const hostile = 'fatal: \x1b]52;c;cHduZWQ=\x07 oops \x9b31m red\x1b[0m';
    const shell = new HostShell(inBox((args) => (isBundle(args) ? { code: 3 } : isStatus(args) ? { code: 1, stderr: hostile } : undefined)));
    const { error } = await backend(shell).collect('feat-1', project);
    expect(error).toMatch(/^git status failed in the box \(exit 1\): fatal: /);
    expect(error).not.toMatch(/[\u001b\u0007\u0080-\u009f]/);

    const removing = new FakeShell((_cmd, args) => (isRm(args) ? { code: 1, stderr: hostile } : undefined));
    const removal = (await backend(removing).remove('feat-1').catch((e: unknown) => e)) as Error;
    expect(removal.message).toMatch(/^docker rm failed \(exit 1\): fatal: /);
    expect(removal.message).not.toMatch(/[\u001b\u0007\u0080-\u009f]/);

    const starting = new FakeShell((_cmd, args) => (guest(args).includes("'docker' 'run'") ? { code: 1, stderr: hostile } : undefined));
    const start = (await backend(starting).start('feat-1', project, { brief: 'b', model: 'm', name: 'n' }, []).catch((e: unknown) => e)) as Error;
    expect(start.message).toMatch(/^docker run failed \(exit 1\): fatal: /);
    expect(start.message).not.toMatch(/[\u001b\u0007\u0080-\u009f]/);
  });

  it('removes a box with no new commits and a clean work tree', async () => {
    await boxCommitBundle();
    const shell = new HostShell(inBox((args) => (isBundle(args) ? { code: 3 } : undefined)));
    expect(await backend(shell).collect('feat-1', project)).toEqual({ fetched: 0, removed: true });
    const status = shell.guestCmds().find((c) => c.includes('status --porcelain'))!;
    expect(status).toContain("'bash' '-c'");
    expect(shell.guestCmds().slice(-2)).toEqual(REMOVAL);
  });

  it('keeps a box with no new commits but uncommitted changes', async () => {
    await boxCommitBundle();
    const shell = new HostShell(inBox((args) => (isBundle(args) ? { code: 3 } : isStatus(args) ? { stdout: Buffer.from(' M a.txt\n') } : undefined)));
    expect(await backend(shell).collect('feat-1', project)).toEqual({ fetched: 0, removed: false, kept: 'dirty' });
    expect(shell.guestCmds().some(isRmCmd)).toBe(false);
  });

  it('keeps a box with no new commits when git status fails in it', async () => {
    await boxCommitBundle();
    const shell = new HostShell(inBox((args) => (isBundle(args) ? { code: 3 } : isStatus(args) ? { code: 128, stderr: 'fatal: not a git repository' } : undefined)));
    expect(await backend(shell).collect('feat-1', project)).toEqual({
      fetched: 0,
      removed: false,
      error: 'git status failed in the box (exit 128): fatal: not a git repository',
    });
    expect(shell.guestCmds().some(isRmCmd)).toBe(false);
  });

  it('keeps a box with no new commits when git status cannot run', async () => {
    await boxCommitBundle();
    const shell = new HostShell(inBox((args) => {
      if (isStatus(args)) throw new Error('ssh vanished');
      return isBundle(args) ? { code: 3 } : undefined;
    }));
    expect(await backend(shell).collect('feat-1', project)).toEqual({ fetched: 0, removed: false, error: 'ssh vanished' });
    expect(shell.guestCmds().some(isRmCmd)).toBe(false);
  });

  // A wedged VM must not hold a close for guestExec's 10 minutes on a step that takes seconds.
  it('bounds git status and docker rm to the short step timeout, but not the bundle fetch', async () => {
    await boxCommitBundle();
    const shell = new HostShell(inBox((args) => (isBundle(args) ? { code: 3 } : undefined)));
    await backend(shell).collect('feat-1', project);
    const ssh = shell.calls.filter((c) => c.cmd === 'ssh');
    const timeoutOf = (match: (args: readonly string[]) => boolean) => ssh.find((c) => match(c.args))!.timeoutMs;
    expect(timeoutOf(isStatus)).toBe(60_000);
    expect(timeoutOf(isRm)).toBe(60_000);
    expect(timeoutOf(isBundle)).toBeGreaterThan(60_000);
  });

  it('keeps the box and says why when the fetch fails', async () => {
    const shell = new FakeShell((cmd) => (cmd === 'git' ? { code: 1 } : undefined));
    const result = await backend(shell).collect('feat-1', project);
    expect(result).toEqual({ fetched: 0, removed: false, error: `no base recorded for box feat-1 in ${project}; push it first` });
    expect(shell.guestCmds().some((c) => c.includes("'docker' 'rm'"))).toBe(false);
  });
});

describe('TarfaBoxBackend.available', () => {
  it('is false without the state dir, and asks nothing', async () => {
    const shell = new FakeShell();
    expect(await backend(shell).available()).toBe(false);
    expect(shell.calls).toEqual([]);
  });

  it('follows the VM unit once the state dir exists', async () => {
    await mkdir(target.paths.stateDir, { recursive: true });
    const active = new FakeShell((cmd) => (cmd === 'systemctl' ? { stdout: Buffer.from('ActiveState=active\nMainPID=0\n') } : undefined));
    const inactive = new FakeShell((cmd) => (cmd === 'systemctl' ? { stdout: Buffer.from('ActiveState=inactive\nMainPID=0\n') } : undefined));
    expect(await backend(active).available()).toBe(true);
    expect(await backend(inactive).available()).toBe(false);
  });

  it('bounds the probe: every command gets a timeout, and a hung one reads as unavailable', async () => {
    await mkdir(target.paths.stateDir, { recursive: true });
    const recorded = new FakeShell((cmd) => (cmd === 'systemctl' ? { stdout: Buffer.from('ActiveState=active\nMainPID=0\n') } : undefined));
    expect(await backend(recorded).available()).toBe(true);
    expect(recorded.calls.map((c) => c.timeoutMs)).toEqual([5000]);
    const hung: Shell = { run: () => new Promise<ShellResult>(() => undefined) };
    expect(await new TarfaBoxBackend({ target, shell: hung, recipesDir, probeTimeoutMs: 20 }).available()).toBe(false);
  });

  it('is false when systemctl cannot run', async () => {
    await mkdir(target.paths.stateDir, { recursive: true });
    const shell: Shell = { run: async () => Promise.reject(new Error('spawn systemctl ENOENT')) };
    expect(await backend(shell).available()).toBe(false);
  });
});

describe('TarfaBoxBackend short steps', () => {
  it('bounds listing, removing and the image check to the short step timeout', async () => {
    const shell = new FakeShell();
    const boxes = backend(shell);
    await boxes.list();
    await boxes.remove('feat-1');
    await boxes.start('feat-1', project, { brief: '', model: 'opus', name: 'feat-1' }, []).catch(() => undefined);
    const ssh = shell.calls.filter((c) => c.cmd === 'ssh');
    expect(ssh.find((c) => guest(c.args).includes('docker inspect') || guest(c.args).includes("'ps'"))!.timeoutMs).toBe(60_000);
    expect(ssh.find((c) => isRmCmd(guest(c.args)))!.timeoutMs).toBe(60_000);
    expect(ssh.find((c) => guest(c.args).includes("'image' 'inspect'"))!.timeoutMs).toBe(60_000);
  });
});

describe('TarfaBoxBackend.list and attachArgv', () => {
  it('lists box names and attaches over the VM ssh', async () => {
    const shell = new FakeShell(() => ({ stdout: Buffer.from('/box-feat-1 running 2147483648\n/box-feat-2 exited 2147483648\n') }));
    const box = backend(shell);
    expect(await box.list()).toEqual(['feat-1', 'feat-2']);
    const argv = box.attachArgv('feat-1');
    expect(argv[0]).toBe('ssh');
    expect(argv).toContain('47122');
    expect(argv.at(-1)).toContain("'box-feat-1'");
  });

  it("names the boxes with a box/<name> branch in the project", async () => {
    git(project, 'branch', 'box/proj-1');
    git(project, 'branch', 'box/proj-3');
    git(project, 'branch', 'other');
    expect(await backend(new HostShell()).branches(project)).toEqual(['proj-1', 'proj-3']);
  });

  it('says so when the project has no repository', async () => {
    await expect(backend(new HostShell()).branches(tmp)).rejects.toThrow(`listing the box branches of ${tmp} failed`);
  });

  it('removes a box with its volumes, saving its Claude sessions first', async () => {
    const tgz = execFileSync('tar', ['-czf', '-', '-C', tmp, 'acme']);
    const shell = new HostShell((_cmd, args) => (guest(args).includes('tar -czf -') ? { stdout: tgz } : undefined));
    await backend(shell).remove('feat-1');
    expect(shell.guestCmds()).toEqual([expect.stringContaining('tar -czf -'), ...REMOVAL]);
    expect(await readdir(join(tmp, 'state', 'sessions'))).toHaveLength(1);
  });

  // It removes a box that failed to start, whose Claude Code would otherwise work on unseen.
  it('removes the box even when saving its sessions fails', async () => {
    const shell = new FakeShell((_cmd, args) => (guest(args).includes('tar -czf -') ? { code: 2 } : undefined));
    await backend(shell).remove('feat-1');
    expect(shell.guestCmds().slice(-2)).toEqual(REMOVAL);
  });

  it('bounds the save before a removal to the short step timeout', async () => {
    const shell = new FakeShell((_cmd, args) => (guest(args).includes('tar -czf -') ? { code: 3 } : undefined));
    await backend(shell).remove('feat-1');
    expect(shell.calls.find((c) => c.cmd === 'ssh' && guest(c.args).includes('tar -czf -'))!.timeoutMs).toBe(60_000);
  });
});

describe('TarfaBoxBackend channel', () => {
  const boxCmds = (shell: FakeShell) => shell.guestCmds().filter((c) => c.includes("'docker' 'exec'"));

  it('installChannel sends the script on stdin and runs install, never on argv', async () => {
    const shell = new FakeShell();
    await backend(shell).installChannel('feat-1');
    const call = shell.calls.find((c) => c.cmd === 'ssh')!;
    expect(call.input?.toString('utf8')).toBe(BOX_CHANNEL_SCRIPT);
    expect(call.args.join(' ')).not.toContain(BOX_CHANNEL_SCRIPT.slice(0, 200));
    expect(call.args.at(-1)).toContain('channel.cjs install');
    expect(call.args.at(-1)).toContain("'-u' 'agent'");
    expect(call.timeoutMs).toBeDefined();
    expect(call.timeoutMs!).toBeLessThanOrEqual(60_000);
  });

  it('installChannel fails when the install fails', async () => {
    const shell = new FakeShell(() => ({ code: 1, stderr: 'no node' }));
    await expect(backend(shell).installChannel('feat-1')).rejects.toThrow(/installing the box channel failed \(exit 1\): no node/);
  });

  it("installChannel's error carries the box's reason, made printable and capped", async () => {
    const shell = new FakeShell(() => ({ code: 1, stderr: `refused: \u001b[31msettings.json is not valid JSON${'x'.repeat(5000)}\n` }));
    const error = (await backend(shell).installChannel('feat-1').catch((e: unknown) => e)) as Error;
    expect(error.message).toContain('refused: ?[31msettings.json is not valid JSON');
    expect(error.message).not.toContain('\u001b');
    expect(error.message.length).toBeLessThan(400);
  });

  it("deliverInto reads the box's JSON answer", async () => {
    const shell = new FakeShell(() => ({ stdout: Buffer.from('{"ok":true}\n') }));
    expect(await backend(shell).deliverInto('feat-1', '{"k":"x"}\n')).toEqual({ ok: true });
    const call = shell.calls.find((c) => c.cmd === 'ssh')!;
    expect(call.input?.toString('utf8')).toBe('{"k":"x"}\n');
    expect(call.args.at(-1)).toContain('channel.cjs deliver');
    const refused = new FakeShell(() => ({ stdout: Buffer.from('{"ok":false,"reason":"unknown workspace"}\n') }));
    expect(await backend(refused).deliverInto('feat-1', 'f')).toEqual({ ok: false, reason: 'unknown workspace' });
  });

  it('turns a garbage answer into a printable failure', async () => {
    const garbage = new FakeShell(() => ({ stdout: Buffer.from('not json') }));
    expect(await backend(garbage).deliverInto('feat-1', 'f')).toEqual({ ok: false, reason: 'the box gave no answer' });
    const escape = new FakeShell(() => ({ stdout: Buffer.from(`{"ok":false,"reason":"\\u001b[31m${'x'.repeat(500)}"}\n`) }));
    const result = await backend(escape).deliverInto('feat-1', 'f');
    expect(result.ok).toBe(false);
    const reason = (result as { reason: string }).reason;
    expect(reason).not.toContain('\u001b');
    expect(reason.length).toBeLessThanOrEqual(200);
  });

  it('deliverInto reports a failed exec without throwing', async () => {
    const shell = new FakeShell(() => ({ code: 255, stderr: 'down' }));
    expect(await backend(shell).deliverInto('feat-1', 'f')).toEqual({ ok: false, reason: 'the box gave no answer' });
  });

  it('replyInto refuses an id that is not 16 hex', async () => {
    const shell = new FakeShell();
    await expect(backend(shell).replyInto('feat-1', '../../x', 'delivered')).rejects.toThrow(/reply id/);
    expect(shell.calls).toEqual([]);
  });

  it('replyInto cuts a long refusal reason and strips escapes', async () => {
    const shell = new FakeShell();
    await backend(shell).replyInto('feat-1', '0123456789abcdef', `refused: \u001b${'x'.repeat(500)}`);
    const reason = (JSON.parse(shell.calls.find((c) => c.cmd === 'ssh')!.input!.toString('utf8')) as { reason: string }).reason;
    expect(reason).not.toContain('\u001b');
    expect(reason.length).toBeLessThanOrEqual(200);
  });

  it("replyInto writes the script's reply format through stdin", async () => {
    const id = '0123456789abcdef';
    const shell = new FakeShell();
    await backend(shell).replyInto('feat-1', id, 'delivered');
    await backend(shell).replyInto('feat-1', id, 'refused: not your parent');
    const [a, b] = shell.calls.filter((c) => c.cmd === 'ssh');
    expect(JSON.parse(a!.input!.toString('utf8'))).toEqual({ result: 'delivered' });
    expect(JSON.parse(b!.input!.toString('utf8'))).toEqual({ result: 'refused', reason: 'not your parent' });
    await backend(shell).replyInto('feat-1', id, 'asked: the phone was asked');
    expect(JSON.parse(shell.calls.filter((c) => c.cmd === 'ssh')[2]!.input!.toString('utf8'))).toEqual({ result: 'asked', message: 'the phone was asked' });
    expect(a!.args.at(-1)).toContain(`replies/${id}.json`);
    expect(a!.args.at(-1)).toContain('mkdir -p');
  });

  it('start installs the channel before pushing the launch', async () => {
    const shell = new FakeShell((cmd, args) => {
      if (cmd === 'git') return { code: 128, stderr: 'fatal: bad revision' };
      if (cmd === 'ssh' && guest(args).includes('.git ]')) return { stdout: Buffer.from('none\n') };
      return undefined;
    });
    await expect(backend(shell).start('feat-1', project, { brief: 'b', model: 'm', name: 'n' }, [])).rejects.toThrow();
    const cmds = shell.guestCmds();
    const run = cmds.findIndex((c) => c.includes("'docker' 'run'"));
    const install = cmds.findIndex((c) => c.includes('channel.cjs install'));
    const push = cmds.findIndex((c) => c.includes('.git ]'));
    expect(run).toBeLessThan(install);
    expect(install).toBeLessThan(push);
  });

  it('removes the box when installing the channel fails', async () => {
    const shell = new FakeShell((_cmd, args) => (guest(args).includes('channel.cjs install') ? { code: 1, stderr: 'boom' } : undefined));
    await expect(backend(shell).start('feat-1', project, { brief: 'b', model: 'm', name: 'n' }, [])).rejects.toThrow(/installing the box channel failed/);
    expect(shell.guestCmds().slice(-2)).toEqual(REMOVAL);
  });

  describe('readChannel', () => {
    function fakeSpawn() {
      const stdout = Object.assign(new EventEmitter(), { pause: vi.fn(), resume: vi.fn(), destroy: vi.fn() });
      const proc = Object.assign(new EventEmitter(), {
        stdout,
        stdin: Object.assign(new EventEmitter(), { end: vi.fn() }),
        kill: vi.fn(),
      });
      const spawnFn = vi.fn(() => proc);
      const stream = (from: number | 'end') =>
        new TarfaBoxBackend({ target, shell: new FakeShell(), recipesDir, spawn: spawnFn as never }).readChannel('feat-1', from);
      return { proc, spawnFn, stream };
    }

    it("execs read with the offset as the agent user, over ssh with the agent's child env", () => {
      const { spawnFn, stream } = fakeSpawn();
      stream(42);
      stream('end');
      const [cmd, args, options] = spawnFn.mock.calls[0] as unknown as [string, string[], { stdio: unknown; env: Record<string, string> }];
      expect(cmd).toBe('ssh');
      expect(args).toContain('ServerAliveInterval=10');
      expect(args.at(-1)).toContain("'docker' 'exec' '-i' '-u' 'agent' 'box-feat-1' 'node' '/home/agent/.tarfa-box/channel.cjs' 'read' '42'");
      expect((spawnFn.mock.calls[1] as unknown as [string, string[]])[1].at(-1)).toContain("'read' 'end'");
      expect(options.stdio).toEqual(['pipe', 'pipe', 'ignore']);
      expect(Object.keys(options.env).some((k) => k.startsWith('TARFA_'))).toBe(false);
    });

    it('streams chunks and the end, and stop ends stdin and kills ssh', () => {
      const { proc, stream } = fakeSpawn();
      const s = stream(0);
      const chunks: Buffer[] = [];
      const ended = vi.fn();
      s.onData((c) => chunks.push(c));
      s.onEnd(ended);
      proc.stdout.emit('data', Buffer.from('a'));
      expect(chunks.map(String)).toEqual(['a']);
      expect(proc.stdin.end).not.toHaveBeenCalled();
      proc.emit('close');
      expect(ended).toHaveBeenCalledTimes(1);
      s.stop();
      expect(proc.stdin.end).toHaveBeenCalled();
      expect(proc.kill).toHaveBeenCalled();
    });

    it("pauses and resumes ssh's stdout, and stop drops a paused stdout", () => {
      const { proc, stream } = fakeSpawn();
      const s = stream(0);
      s.pause();
      expect(proc.stdout.pause).toHaveBeenCalledTimes(1);
      s.resume();
      expect(proc.stdout.resume).toHaveBeenCalledTimes(1);
      s.pause();
      s.stop();
      expect(proc.stdout.destroy).toHaveBeenCalled();
    });

    it('ends the stream once on a spawn error, then a close', () => {
      const { proc, stream } = fakeSpawn();
      const s = stream(0);
      const ended = vi.fn();
      s.onEnd(ended);
      expect(() => proc.emit('error', new Error('spawn ssh ENOENT'))).not.toThrow();
      proc.emit('close');
      expect(ended).toHaveBeenCalledTimes(1);
    });

    it('calls an onEnd registered after the stream ended', () => {
      const { proc, stream } = fakeSpawn();
      const s = stream(0);
      proc.emit('close');
      const ended = vi.fn();
      s.onEnd(ended);
      expect(ended).toHaveBeenCalledTimes(1);
    });

    it('survives an EPIPE on the kept-open stdin', () => {
      const { proc, stream } = fakeSpawn();
      stream(0);
      expect(() => proc.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).not.toThrow();
    });

    it('stops once however many times stop is called', () => {
      const { proc, stream } = fakeSpawn();
      const s = stream(0);
      s.stop();
      s.stop();
      expect(proc.stdin.end).toHaveBeenCalledTimes(1);
      expect(proc.kill).toHaveBeenCalledTimes(1);
    });
  });
});
