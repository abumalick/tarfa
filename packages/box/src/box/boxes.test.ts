import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { boxOfToken } from './identity';
import { boxRole, saveBoxRole } from '../role/role';
import { liveGrants, saveGrant } from '../grant/grant';
import type { Shell, ShellResult } from '../ports/shell';
import { boxPaths, type GuestTarget } from '../vm/vm';
import { attachCommand, boxExecFor, buildImage, createBox, listBoxes, removeBox } from './boxes';
import { BoxExistsError } from './name';

type Call = { cmd: string; args: readonly string[]; input?: Buffer; maxStdoutBytes?: number };

class FakeShell implements Shell {
  calls: Call[] = [];
  constructor(private readonly respond: (guestCmd: string) => Partial<ShellResult> | undefined = () => undefined) {}

  async run(cmd: string, args: readonly string[], opts?: { input?: Buffer; maxStdoutBytes?: number }): Promise<ShellResult> {
    this.calls.push({ cmd, args, input: opts?.input, maxStdoutBytes: opts?.maxStdoutBytes });
    const custom = this.respond(args.at(-1)!);
    return { code: 0, stdout: Buffer.alloc(0), stderr: '', ...custom };
  }

  guestCmds(): string[] {
    return this.calls.map((c) => {
      expect(c.cmd).toBe('ssh');
      return c.args.at(-1)!;
    });
  }
}

const target: GuestTarget = { paths: boxPaths(mkdtempSync(join(tmpdir(), 'boxes-test-'))), sshPort: 47122 };
afterAll(() => rmSync(target.paths.stateDir, { recursive: true, force: true }));

/** Runs a guest command string through a real bash with `sudo` stubbed to print its argv. */
function guestArgv(guestCmd: string): string[] {
  const out = execFileSync('bash', ['-c', `sudo() { printf '%s\\0' "$@"; }\n${guestCmd}`]);
  return out.toString().split('\0').slice(0, -1);
}

/** The docker run of a create: the broker CA is installed after it. */
const runOf = (shell: FakeShell) => shell.guestCmds().find((c) => guestArgv(c)[1] === 'run')!;

/** The token a create handed its box, read from the env file on docker run's stdin. */
const tokenOf = (shell: FakeShell) => /^CLAUDE_CODE_OAUTH_TOKEN=(.*)$/m.exec(shell.calls.find((c) => c.input)!.input!.toString())![1]!;

describe('createBox', () => {
  it('refuses a name that already exists', async () => {
    const shell = new FakeShell((cmd) => (cmd.includes("'docker' 'ps'") ? { stdout: Buffer.from('box-other\nbox-feat-1\n') } : undefined));
    await expect(createBox(shell, target, { name: 'feat-1' })).rejects.toThrow(new BoxExistsError('feat-1'));
    expect(shell.guestCmds().some((c) => c.includes("'docker' 'run'"))).toBe(false);
  });

  it('takes docker refusing the name, after another create took it since the check, as the box existing', async () => {
    const conflict = 'docker: Error response from daemon: Conflict. The container name "/box-feat-1" is already in use by container "0123abcd". You have to remove (or rename) that container to be able to reuse that name.';
    const shell = new FakeShell((cmd) => (cmd.includes("'docker' 'run'") ? { code: 125, stderr: conflict } : undefined));
    await expect(createBox(shell, target, { name: 'feat-1' })).rejects.toBeInstanceOf(BoxExistsError);
  });

  it('reports any other docker run failure as such', async () => {
    const shell = new FakeShell((cmd) => (cmd.includes("'docker' 'run'") ? { code: 125, stderr: 'no such image' } : undefined));
    await expect(createBox(shell, target, { name: 'feat-1' })).rejects.toThrow('docker run failed (exit 125): no such image');
  });

  it('does not take a name that only prefixes an existing one as taken', async () => {
    const shell = new FakeShell((cmd) => (cmd.includes("'docker' 'ps'") ? { stdout: Buffer.from('box-feat-10\n') } : undefined));
    await createBox(shell, target, { name: 'feat-1' });
    expect(guestArgv(runOf(shell))[1]).toBe('run');
  });

  it('runs the container args through sudo, with defaults', async () => {
    const shell = new FakeShell();
    await createBox(shell, target, { name: 'feat-1' });
    const argv = guestArgv(runOf(shell));
    expect(argv.slice(0, 3)).toEqual(['docker', 'run', '-d']);
    expect(argv).toContain('2048m');
    expect(argv).toContain('box-feat-1');
    expect(argv[argv.indexOf('--runtime') + 1]).toBe('sysbox-runc');
    expect(argv).not.toContain('--privileged');
    expect(argv.at(-1)).toBe('tarfa-box-agent');
  });

  it('puts the box on a network of its own, made before the box', async () => {
    const shell = new FakeShell();
    await createBox(shell, target, { name: 'feat-1' });
    const argvs = shell.guestCmds().map(guestArgv);
    const net = argvs.findIndex((a) => a[1] === 'network');
    expect(argvs[net]).toEqual(['docker', 'network', 'create', 'box-feat-1']);
    const run = argvs.findIndex((a) => a[1] === 'run');
    expect(net).toBeLessThan(run);
    expect(argvs[run]![argvs[run]!.indexOf('--network') + 1]).toBe('box-feat-1');
  });

  it('gives the box a token of its own on stdin, kept on the host as a hash', async () => {
    const shell = new FakeShell();
    await createBox(shell, target, { name: 'feat-1' });
    const run = shell.calls.find((c) => c.input)!;
    const token = /^CLAUDE_CODE_OAUTH_TOKEN=(.*)$/m.exec(run.input!.toString())![1]!;
    expect(shell.calls.every((c) => !c.args.join(' ').includes(token.split('.')[1]!))).toBe(true);
    expect(await boxOfToken(target.paths.tokensDir, token)).toBe('feat-1');
    expect(run.input!.toString()).toContain(`HTTPS_PROXY=http://box:${token}@10.0.2.100:3128`);
  });

  it("records the box's role once it runs, clears one an earlier box of the name left, and records none for a box that did not start", async () => {
    await createBox(new FakeShell(), target, { name: 'feat-5', role: 'dev' });
    expect(boxRole(target.paths.boxRolesDir, 'feat-5')).toBe('dev');
    await saveBoxRole(target.paths.boxRolesDir, 'feat-6', 'dev');
    await createBox(new FakeShell(), target, { name: 'feat-6' });
    expect(boxRole(target.paths.boxRolesDir, 'feat-6')).toBeUndefined();
    const failing = new FakeShell((cmd) => (cmd.includes("'docker' 'run'") ? { code: 125, stderr: 'no such image' } : undefined));
    await expect(createBox(failing, target, { name: 'feat-7', role: 'dev' })).rejects.toThrow();
    expect(boxRole(target.paths.boxRolesDir, 'feat-7')).toBeUndefined();
  });

  it('saves no token, and removes the box and its network, when its role cannot be recorded', async () => {
    const blocked = { paths: { ...target.paths, boxRolesDir: '/proc/tarfa-box-no-such-dir/box-roles' }, sshPort: 47122 };
    const shell = new FakeShell();
    await expect(createBox(shell, blocked, { name: 'feat-9', role: 'dev' })).rejects.toThrow();
    expect(await boxOfToken(target.paths.tokensDir, tokenOf(shell))).toBeUndefined();
    expect(shell.guestCmds().map(guestArgv).slice(-2)).toEqual([
      ['docker', 'rm', '-f', '-v', 'box-feat-9'],
      ['docker', 'network', 'rm', 'box-feat-9'],
    ]);
  });

  it('installs the broker CA into the box as root, from stdin, after it runs', async () => {
    const shell = new FakeShell();
    await createBox(shell, target, { name: 'feat-10' });
    const cmds = shell.guestCmds().map(guestArgv);
    const install = cmds.findIndex((a) => a[1] === 'exec');
    expect(install).toBeGreaterThan(cmds.findIndex((a) => a[1] === 'run'));
    expect(cmds[install]!.slice(0, 7)).toEqual(['docker', 'exec', '-i', '-u', 'root', 'box-feat-10', 'sh']);
    const sent = shell.calls.filter((c) => c.input).map((c) => c.input!.toString());
    expect(sent.some((input) => input.startsWith('-----BEGIN CERTIFICATE-----'))).toBe(true);
    expect(sent.join('')).not.toContain('PRIVATE KEY');
  });

  it('removes the box, its network and token when the CA cannot be installed', async () => {
    const shell = new FakeShell((cmd) => (cmd.includes("'docker' 'exec'") ? { code: 1, stderr: 'update-ca-certificates: not found' } : undefined));
    await expect(createBox(shell, target, { name: 'feat-11' })).rejects.toThrow('installing the broker CA failed');
    expect(await boxOfToken(target.paths.tokensDir, tokenOf(shell))).toBeUndefined();
    expect(shell.guestCmds().map(guestArgv).slice(-2)).toEqual([
      ['docker', 'rm', '-f', '-v', 'box-feat-11'],
      ['docker', 'network', 'rm', 'box-feat-11'],
    ]);
  });

  it('saves no token for a box that did not start', async () => {
    const shell = new FakeShell((cmd) => (cmd.includes("'docker' 'run'") ? { code: 125, stderr: 'no such image' } : undefined));
    await expect(createBox(shell, target, { name: 'feat-2' })).rejects.toThrow('no such image');
    expect(await boxOfToken(target.paths.tokensDir, tokenOf(shell))).toBeUndefined();
  });

  // Two creates of one name both pass the ps check: only the one whose box runs may touch the token.
  it("never touches the token of the box that won a name, whatever the loser's run answers", async () => {
    const winner = new FakeShell();
    await createBox(winner, target, { name: 'race-1' });
    const conflict = 'docker: Error response from daemon: Conflict. The container name "/box-race-1" is already in use by container "0123abcd".';
    for (const reply of [{ code: 125, stderr: conflict }, { code: 125, stderr: 'no such image' }]) {
      const loser = new FakeShell((cmd) => (cmd.includes("'docker' 'run'") ? reply : undefined));
      await expect(createBox(loser, target, { name: 'race-1' })).rejects.toThrow();
    }
    expect(await boxOfToken(target.paths.tokensDir, tokenOf(winner))).toBe('race-1');
  });

  it('removes the box and its network when its token cannot be saved', async () => {
    const blocked = { paths: { ...target.paths, tokensDir: '/proc/tarfa-box-no-such-dir/tokens' }, sshPort: 47122 };
    const shell = new FakeShell();
    await expect(createBox(shell, blocked, { name: 'feat-4' })).rejects.toThrow();
    expect(shell.guestCmds().map(guestArgv).slice(-2)).toEqual([
      ['docker', 'rm', '-f', '-v', 'box-feat-4'],
      ['docker', 'network', 'rm', 'box-feat-4'],
    ]);
  });

  it('reuses the network a crashed create left behind', async () => {
    const shell = new FakeShell((cmd) =>
      cmd.includes("'network' 'create'") ? { code: 1, stderr: 'Error response from daemon: network with name box-feat-1 already exists' } : undefined,
    );
    await createBox(shell, target, { name: 'feat-1' });
    expect(guestArgv(runOf(shell))[1]).toBe('run');
  });

  it('refuses to run the box when its network cannot be made', async () => {
    const shell = new FakeShell((cmd) => (cmd.includes("'network' 'create'") ? { code: 1, stderr: 'could not find an available, non-overlapping IPv4 address pool' } : undefined));
    await expect(createBox(shell, target, { name: 'feat-1' })).rejects.toThrow('docker network create failed (exit 1): could not find an available');
    expect(shell.guestCmds().some((c) => c.includes("'docker' 'run'"))).toBe(false);
  });

  it('removes the network again when the box does not start', async () => {
    const shell = new FakeShell((cmd) => (cmd.includes("'docker' 'run'") ? { code: 125, stderr: 'no such image' } : undefined));
    await expect(createBox(shell, target, { name: 'feat-1' })).rejects.toThrow('no such image');
    expect(guestArgv(shell.guestCmds().at(-1)!)).toEqual(['docker', 'network', 'rm', 'box-feat-1']);
  });

  it('leaves the network of a box another create took the name of', async () => {
    const conflict = 'docker: Error response from daemon: Conflict. The container name "/box-feat-1" is already in use by container "0123abcd".';
    const shell = new FakeShell((cmd) => (cmd.includes("'docker' 'run'") ? { code: 125, stderr: conflict } : undefined));
    await expect(createBox(shell, target, { name: 'feat-1' })).rejects.toBeInstanceOf(BoxExistsError);
    expect(shell.guestCmds().some((c) => c.includes("'network' 'rm'"))).toBe(false);
  });

  it('runs the image it is given', async () => {
    const shell = new FakeShell();
    await createBox(shell, target, { name: 'feat-1', image: 'tarfa-box-recipe-acme' });
    expect(guestArgv(runOf(shell)).at(-1)).toBe('tarfa-box-recipe-acme');
  });

  it('fails when docker cannot be asked, rather than taking the box as absent', async () => {
    const shell = new FakeShell((cmd) => (cmd.includes("'docker' 'ps'") ? { code: 255, stderr: 'ssh: connect refused' } : undefined));
    await expect(createBox(shell, target, { name: 'feat-1' })).rejects.toThrow('connect refused');
    expect(shell.calls).toHaveLength(1);
  });

  it('reports a failed docker run', async () => {
    const shell = new FakeShell((cmd) => (cmd.includes("'docker' 'run'") ? { code: 125, stderr: 'No such image' } : undefined));
    await expect(createBox(shell, target, { name: 'feat-1' })).rejects.toThrow('No such image');
  });

  it('validates the name before running anything', async () => {
    const shell = new FakeShell();
    await expect(createBox(shell, target, { name: "x'; rm -rf /" })).rejects.toThrow('invalid box name');
    expect(shell.calls).toHaveLength(0);
  });
});

describe('listBoxes', () => {
  it('reads name, state and memory limit in MiB', async () => {
    const shell = new FakeShell(() => ({ stdout: Buffer.from('/box-a running 2147483648\n/box-b exited 1073741824\n/other running 0\n') }));
    expect(await listBoxes(shell, target)).toEqual([
      { name: 'a', state: 'running', memMiB: 2048 },
      { name: 'b', state: 'exited', memMiB: 1024 },
    ]);
  });

  it('is empty when there is no box', async () => {
    expect(await listBoxes(new FakeShell(), target)).toEqual([]);
  });

  it('throws when the guest cannot be asked', async () => {
    const shell = new FakeShell(() => ({ code: 255, stderr: 'ssh: timeout' }));
    await expect(listBoxes(shell, target)).rejects.toThrow('ssh: timeout');
  });
});

describe('removeBox', () => {
  it('force-removes the container with its volumes, then its network', async () => {
    const shell = new FakeShell();
    await removeBox(shell, target, 'feat-1');
    expect(shell.guestCmds().map(guestArgv)).toEqual([
      ['docker', 'rm', '-f', '-v', 'box-feat-1'],
      ['docker', 'network', 'rm', 'box-feat-1'],
    ]);
  });

  it('forgets the box role and its grants with it', async () => {
    await createBox(new FakeShell(), target, { name: 'feat-8', role: 'dev' });
    await saveGrant(target.paths.grantsDir, 'feat-8', 'prod-read', new Date(Date.now() + 3_600_000));
    await removeBox(new FakeShell(), target, 'feat-8');
    expect(boxRole(target.paths.boxRolesDir, 'feat-8')).toBeUndefined();
    expect(await liveGrants(target.paths.grantsDir, 'feat-8', new Date())).toEqual([]);
  });

  it('forgets the box token before removing anything', async () => {
    const created = new FakeShell();
    await createBox(created, target, { name: 'feat-3' });
    const token = tokenOf(created);
    let known: string | undefined = 'unchecked';
    const shell = new FakeShell(() => undefined);
    const original = shell.run.bind(shell);
    shell.run = async (cmd, args, opts) => {
      if (known === 'unchecked') known = await boxOfToken(target.paths.tokensDir, token);
      return original(cmd, args, opts);
    };
    await removeBox(shell, target, 'feat-3');
    expect(known).toBeUndefined();
  });

  it('takes a missing network as removed: a box made before boxes had one', async () => {
    for (const stderr of ['Error response from daemon: network box-feat-1 not found', 'Error: No such network: box-feat-1']) {
      const shell = new FakeShell((cmd) => (cmd.includes("'network' 'rm'") ? { code: 1, stderr } : undefined));
      await removeBox(shell, target, 'feat-1');
    }
  });

  it('reports a network that will not go', async () => {
    const shell = new FakeShell((cmd) => (cmd.includes("'network' 'rm'") ? { code: 1, stderr: 'error while removing network: network box-feat-1 has active endpoints' } : undefined));
    await expect(removeBox(shell, target, 'feat-1')).rejects.toThrow('docker network rm failed (exit 1): error while removing network');
  });

  it('validates the name first', async () => {
    const shell = new FakeShell();
    await expect(removeBox(shell, target, '../x')).rejects.toThrow('invalid box name');
    expect(shell.calls).toHaveLength(0);
  });

  it('reports a failure', async () => {
    const shell = new FakeShell(() => ({ code: 1, stderr: 'No such container: box-feat-1' }));
    await expect(removeBox(shell, target, 'feat-1')).rejects.toThrow('No such container');
  });
});

describe('boxExecFor', () => {
  const tricky = `echo 'it''s' $(whoami); echo \`id\` "$HOME" && printf '%s\\n' "a b"`;

  it('runs the command as agent in /work, quoted so the guest shell passes it unchanged', async () => {
    const shell = new FakeShell(() => ({ code: 3, stdout: Buffer.from('out'), stderr: 'err' }));
    const result = await boxExecFor(shell, target, 'feat-1').run(tricky, Buffer.from('in'));
    expect(result).toEqual({ code: 3, stdout: Buffer.from('out'), stderr: 'err' });
    expect(shell.calls[0]!.input).toEqual(Buffer.from('in'));
    expect(guestArgv(shell.guestCmds()[0]!)).toEqual([
      'docker', 'exec', '-i', '-u', 'agent', '-w', '/work', 'box-feat-1', 'bash', '-lc', tricky,
    ]);
  });

  it('runs a non-login shell when asked, for data streams', async () => {
    const shell = new FakeShell();
    await boxExecFor(shell, target, 'feat-1').run('git bundle create - HEAD', undefined, { login: false });
    expect(guestArgv(shell.guestCmds()[0]!).slice(-2)).toEqual(['-c', 'git bundle create - HEAD']);
  });

  it('validates the name before building anything', () => {
    expect(() => boxExecFor(new FakeShell(), target, 'A')).toThrow('invalid box name');
  });

  it('passes a stdout limit down to the shell, 16 MiB unless the caller names one', async () => {
    const shell = new FakeShell();
    await boxExecFor(shell, target, 'feat-1').run('true', undefined, { maxStdoutBytes: 42 });
    await boxExecFor(shell, target, 'feat-1').run('true');
    expect(shell.calls.map((c) => c.maxStdoutBytes)).toEqual([42, 16 * 1024 * 1024]);
  });
});

describe('attachCommand', () => {
  it('is an ssh with a tty into the box tmux session, as a UTF-8 client', () => {
    const argv = attachCommand(target, 'feat-1');
    expect(argv[0]).toBe('ssh');
    expect(argv).toContain('-t');
    expect(argv).toContain('boxadmin@127.0.0.1');
    expect(argv.indexOf('-t')).toBeLessThan(argv.indexOf('boxadmin@127.0.0.1'));
    expect(guestArgv(argv.at(-1)!)).toEqual(['docker', 'exec', '-it', '-u', 'agent', 'box-feat-1', 'tmux', '-u', '-L', 'box', 'attach', '-t', 'main']);
  });

  it('validates the name', () => {
    expect(() => attachCommand(target, 'a;rm')).toThrow('invalid box name');
  });
});

describe('buildImage', () => {
  it('pipes the context tar to docker build with the proxy as build args only', async () => {
    const shell = new FakeShell();
    await buildImage(shell, target, Buffer.from('TAR'));
    expect(shell.calls[0]!.input).toEqual(Buffer.from('TAR'));
    const argv = guestArgv(shell.guestCmds()[0]!);
    expect(argv.slice(0, 4)).toEqual(['docker', 'build', '-t', 'tarfa-box-agent']);
    expect(argv).toContain('HTTPS_PROXY=http://10.0.2.100:3128');
    expect(argv).toContain('https_proxy=http://10.0.2.100:3128');
    expect(argv.at(-1)).toBe('-');
  });

  it('reports a failed build', async () => {
    const shell = new FakeShell(() => ({ code: 1, stderr: 'step 3 failed' }));
    await expect(buildImage(shell, target, Buffer.from('TAR'))).rejects.toThrow('step 3 failed');
  });
});
