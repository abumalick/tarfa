import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { shq, type BoxExec } from '../box/boxes';
import { NodeShell } from '../infrastructure/node-shell';
import { OutputLimitError, type Shell } from '../ports/shell';
import { BOX_CONTROL, fetchOut, forgetBase, NoNewCommitsError, parseExtra, pushIn, replaceControls } from './transfer';

const hostShell = new NodeShell();

// The suite also runs inside git hooks, which export GIT_DIR / GIT_INDEX_FILE.
const cleanEnv: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], { env: cleanEnv }).toString().trim();
}

function gitBytes(dir: string, ...args: string[]): Buffer {
  return execFileSync('git', ['-C', dir, ...args], { env: cleanEnv, maxBuffer: 64 * 1024 * 1024 });
}

/**
 * Stands in for a box: runs each command in `work`, the box's /work, through the real NodeShell, with
 * the box's control dir moved to `<work>/../control`. `cmds` records the commands as the box gets them.
 */
function localBox(work: string): BoxExec & { cmds: string[]; logins: (boolean | undefined)[]; inputs: (string | undefined)[] } {
  const cmds: string[] = [];
  const logins: (boolean | undefined)[] = [];
  const inputs: (string | undefined)[] = [];
  const shell = new NodeShell();
  const control = join(work, '..', 'control');
  const prelude = `unset $(compgen -e | grep '^GIT_'); export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null; cd ${shq(work)} || exit 1\n`;
  return {
    cmds,
    logins,
    inputs,
    run: (cmd, input, opts) => {
      cmds.push(cmd);
      logins.push(opts?.login);
      inputs.push(input?.toString('utf8'));
      return shell.run('bash', ['-c', prelude + cmd.replaceAll(BOX_CONTROL, control)], { input, maxStdoutBytes: opts?.maxStdoutBytes });
    },
  };
}

/** A hostile box: whatever it is asked, it answers with these bytes. */
function hostileBox(bytes: Buffer): BoxExec {
  return { run: async () => ({ code: 0, stdout: bytes, stderr: '' }) };
}

function refs(repo: string): string {
  return git(repo, 'for-each-ref', '--format=%(refname) %(objectname)');
}

function splitBundle(bytes: Buffer): { header: string; pack: Buffer } {
  const end = bytes.indexOf('\n\n') + 2;
  return { header: bytes.subarray(0, end).toString(), pack: bytes.subarray(end) };
}

let root: string;
let host: string;
let work: string;
let base: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'box-transfer-'));
  host = join(root, 'host');
  work = join(root, 'work');
  mkdirSync(work);
  mkdirSync(host);
  git(host, 'init', '-q', '-b', 'main');
  writeFileSync(join(host, 'a.txt'), 'base\n');
  git(host, 'add', 'a.txt');
  git(host, 'commit', '-q', '-m', 'base');
  base = git(host, 'rev-parse', 'HEAD');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** An attacker's repo, cloned from the host, whose commits get bundled by hand. */
function attackerRepo(): string {
  const dir = join(root, 'attacker');
  execFileSync('git', ['clone', '-q', host, dir], { env: cleanEnv });
  writeFileSync(join(dir, 'evil.txt'), 'evil\n');
  git(dir, 'add', 'evil.txt');
  git(dir, 'commit', '-q', '-m', 'evil');
  return dir;
}

describe('pushIn', () => {
  it('clones the base commit into the box with no remotes and a neutral identity', async () => {
    const box = localBox(work);
    await pushIn(hostShell, box, host, 'feat-1', 'HEAD', []);
    expect(git(work, 'rev-parse', 'HEAD')).toBe(base);
    expect(git(work, 'remote')).toBe('');
    expect(readFileSync(join(work, 'a.txt'), 'utf8')).toBe('base\n');
    expect(git(work, 'config', '--local', 'user.name')).toBe('agent');
    expect(git(work, 'config', '--local', 'user.email')).toBe('agent@box.invalid');
    expect(git(work, 'status', '--porcelain')).toBe('');
    expect(git(host, 'rev-parse', 'refs/box-base/feat-1')).toBe(base);
  });

  it('writes no ready marker without launch data', async () => {
    await pushIn(hostShell, localBox(work), host, 'feat-1', 'HEAD', []);
    expect(existsSync(join(root, 'control', 'ready'))).toBe(false);
  });

  it('writes the launch data to the control dir out of /work, ready last', async () => {
    const box = localBox(work);
    await pushIn(hostShell, box, host, 'feat-1', 'HEAD', [], {
      launch: { brief: 'Fix the bug.\n', model: 'sonnet', name: 'fix-bug', notes: 'Run npm test.' },
    });
    expect(BOX_CONTROL).toBe('/home/agent/.tarfa-box');
    const control = join(root, 'control');
    expect(readdirSync(control).sort()).toEqual(['brief.md', 'model', 'name', 'notes.md', 'ready']);
    expect(readFileSync(join(control, 'brief.md'), 'utf8')).toBe('Fix the bug.\n');
    expect(readFileSync(join(control, 'model'), 'utf8')).toBe('sonnet');
    expect(readFileSync(join(control, 'name'), 'utf8')).toBe('fix-bug');
    expect(readFileSync(join(control, 'notes.md'), 'utf8')).toBe('Run npm test.');

    const writes = box.cmds.filter((cmd) => !cmd.includes('rm -f')).flatMap((cmd) => [...cmd.matchAll(/\/home\/agent\/\.tarfa-box\/([a-z.]+)/g)].map((m) => m[1]));
    expect(writes.at(-1)).toBe('ready');
    expect(new Set(writes.slice(0, -1))).toEqual(new Set(['brief.md', 'model', 'name', 'notes.md']));
    // The content goes on stdin, never into a command.
    expect(box.cmds.some((cmd) => cmd.includes('Fix the bug') || cmd.includes('Run npm test'))).toBe(false);
    expect(box.cmds.some((cmd) => cmd.includes('.box') && !cmd.includes('.tarfa-box'))).toBe(false);
    expect(box.cmds.some((cmd) => cmd.includes('info/exclude'))).toBe(false);
    expect(existsSync(join(work, '.box'))).toBe(false);
  });

  it('writes no file for an empty brief or an absent part, and clears what an earlier push left', async () => {
    const box = localBox(work);
    await pushIn(hostShell, box, host, 'feat-1', 'HEAD', [], { launch: { brief: 'old', model: 'opus', notes: 'old notes' } });
    // What the entrypoint leaves once claude has started.
    renameSync(join(root, 'control', 'ready'), join(root, 'control', 'started'));
    await pushIn(hostShell, box, host, 'feat-1', 'HEAD', [], { force: true, launch: { brief: '', name: 'n' } });
    expect(readdirSync(join(root, 'control')).sort()).toEqual(['name', 'ready']);
  });

  it('keeps the box channel that lives in the control dir: only the launch files are replaced', async () => {
    const control = join(root, 'control');
    mkdirSync(join(control, 'replies'), { recursive: true });
    writeFileSync(join(control, 'channel.cjs'), '// channel');
    writeFileSync(join(control, 'events.jsonl'), '{}\n');
    writeFileSync(join(control, 'replies', 'a1.json'), '{}');
    await pushIn(hostShell, localBox(work), host, 'feat-1', 'HEAD', [], { launch: { brief: 'Fix it.', model: 'sonnet' } });
    expect(readdirSync(control).sort()).toEqual(['brief.md', 'channel.cjs', 'events.jsonl', 'model', 'ready', 'replies']);
    expect(readFileSync(join(control, 'channel.cjs'), 'utf8')).toBe('// channel');
    expect(readdirSync(join(control, 'replies'))).toEqual(['a1.json']);
    expect(statSync(control).mode & 0o777).toBe(0o700);
  });

  it('refuses a box whose /work is already a repository, unless forced', async () => {
    const box = localBox(work);
    await pushIn(hostShell, box, host, 'feat-1', 'HEAD', []);
    writeFileSync(join(work, 'agent-work.txt'), 'x\n');
    await expect(pushIn(hostShell, box, host, 'feat-1', 'HEAD', [])).rejects.toThrow('already has a git repository');
    expect(existsSync(join(work, 'agent-work.txt'))).toBe(true);
    await pushIn(hostShell, box, host, 'feat-1', 'HEAD', [], { force: true });
    expect(existsSync(join(work, 'agent-work.txt'))).toBe(false);
    expect(git(work, 'rev-parse', 'HEAD')).toBe(base);
  });

  it('streams extras in without following symlinks out of them', async () => {
    const extra = join(root, 'extra');
    mkdirSync(join(extra, 'sub'), { recursive: true });
    writeFileSync(join(extra, 'sub', 'conf.json'), '{}\n');
    writeFileSync(join(root, 'secret.txt'), 'host secret\n');
    symlinkSync(join(root, 'secret.txt'), join(extra, 'link'));
    const single = join(root, 'single.env');
    writeFileSync(single, 'A=1\n');
    await pushIn(hostShell, localBox(work), host, 'feat-1', 'HEAD', [
      { hostPath: extra, boxPath: '/work/cfg' },
      { hostPath: single, boxPath: '/work/env/.env' },
    ]);
    expect(readFileSync(join(work, 'cfg', 'sub', 'conf.json'), 'utf8')).toBe('{}\n');
    expect(readlinkSync(join(work, 'cfg', 'link'))).toBe(join(root, 'secret.txt'));
    expect(readFileSync(join(work, 'env', '.env'), 'utf8')).toBe('A=1\n');
  });

  it.each(['/etc/x', '/work/../etc', 'work/x', '/work', '/workshop/x'])('refuses the box path %s before touching the box', async (boxPath) => {
    const box = localBox(work);
    await expect(pushIn(hostShell, box, host, 'feat-1', 'HEAD', [{ hostPath: host, boxPath }])).rejects.toThrow('under /work');
    expect(box.cmds).toEqual([]);
  });

  it('refuses a host path that is a symlink', async () => {
    const box = localBox(work);
    writeFileSync(join(root, 'target.env'), 'A=1\n');
    symlinkSync(join(root, 'target.env'), join(root, 'link.env'));
    await expect(pushIn(hostShell, box, host, 'feat-1', 'HEAD', [{ hostPath: join(root, 'link.env'), boxPath: '/work/.env' }])).rejects.toThrow('symlink');
    expect(box.cmds).toEqual([]);
  });

  it('refuses host paths that hold or sit in secret folders, after resolving links', async () => {
    const home = join(root, 'home');
    for (const dir of ['.ssh', '.gnupg', '.tarfa', '.config/tarfa-box', '.local/share/tarfa-box', '.config/Bitwarden CLI', '.aws']) {
      mkdirSync(join(home, dir), { recursive: true });
    }
    writeFileSync(join(home, '.ssh', 'id_ed25519'), 'key\n');
    mkdirSync(join(root, 'via'));
    symlinkSync(join(home, '.aws'), join(root, 'via', 'aws'));
    const box = localBox(work);
    for (const hostPath of [join(home, '.ssh'), join(home, '.ssh', 'id_ed25519'), join(home, '.config', 'Bitwarden CLI'), home, `${join(root, 'via', 'aws')}/`]) {
      await expect(pushIn(hostShell, box, host, 'feat-1', 'HEAD', [{ hostPath, boxPath: '/work/x' }], { home })).rejects.toThrow('secret');
    }
    expect(box.cmds).toEqual([]);
  });

  it('refuses every credential file and folder on the list, and a hard link to one', async () => {
    const home = join(root, 'home');
    const dirs = ['.claude', '.config/gh', '.docker', '.kube', '.config/gcloud'];
    const files = ['.claude.json', '.netrc', '.git-credentials', '.npmrc', '.pypirc'];
    for (const dir of dirs) mkdirSync(join(home, dir), { recursive: true });
    for (const file of files) writeFileSync(join(home, file), 'secret\n');
    // Same inode, a name no path normalisation maps back to ~/.netrc.
    linkSync(join(home, '.netrc'), join(root, 'innocent.txt'));
    const box = localBox(work);
    for (const hostPath of [...dirs, ...files].map((p) => join(home, p)).concat(join(root, 'innocent.txt'))) {
      await expect(pushIn(hostShell, box, host, 'feat-1', 'HEAD', [{ hostPath, boxPath: '/work/x' }], { home }), hostPath).rejects.toThrow('secret');
    }
    expect(box.cmds).toEqual([]);
  });

  it('refuses a relative repo or extra host path before touching the box', async () => {
    const box = localBox(work);
    await expect(pushIn(hostShell, box, 'host', 'feat-1', 'HEAD', [])).rejects.toThrow('repo must be an absolute path: "host"');
    await expect(pushIn(hostShell, box, host, 'feat-1', 'HEAD', [{ hostPath: 'cfg', boxPath: '/work/cfg' }])).rejects.toThrow(
      'extra host path must be an absolute path: "cfg"',
    );
    await expect(fetchOut(hostShell, box, 'host', 'feat-1')).rejects.toThrow('repo must be an absolute path');
    await expect(forgetBase(hostShell, 'host', 'feat-1')).rejects.toThrow('repo must be an absolute path');
    expect(box.cmds).toEqual([]);
  });

  it('runs every box command in a non-login shell, so profile output cannot corrupt the data', async () => {
    const extra = join(root, 'extra');
    mkdirSync(extra);
    writeFileSync(join(extra, 'f'), 'x\n');
    const box = localBox(work);
    await pushIn(hostShell, box, host, 'feat-1', 'HEAD', [{ hostPath: extra, boxPath: '/work/cfg' }]);
    writeFileSync(join(work, 'b.txt'), 'b\n');
    git(work, 'add', 'b.txt');
    git(work, 'commit', '-q', '-m', 'b');
    await fetchOut(hostShell, box, host, 'feat-1');
    expect(box.logins.length).toBeGreaterThan(3);
    expect(box.logins.every((login) => login === false)).toBe(true);
  });

  it('refuses a missing host path and a bad box name before touching the box', async () => {
    const box = localBox(work);
    await expect(pushIn(hostShell, box, host, 'feat-1', 'HEAD', [{ hostPath: join(root, 'nope'), boxPath: '/work/x' }])).rejects.toThrow('nope');
    await expect(pushIn(hostShell, box, host, '../x', 'HEAD', [])).rejects.toThrow('invalid box name');
    expect(box.cmds).toEqual([]);
  });
});

describe('parseExtra', () => {
  it('splits host:box at the first colon', () => {
    expect(parseExtra('/a/b:/work/c:d')).toEqual({ hostPath: '/a/b', boxPath: '/work/c:d' });
  });

  it.each(['/a/b', ':/work/c'])('refuses %j', (spec) => {
    expect(() => parseExtra(spec)).toThrow('host:box');
  });
});

describe('fetchOut', () => {
  async function pushedBox(): Promise<BoxExec> {
    const box = localBox(work);
    await pushIn(hostShell, box, host, 'feat-1', 'HEAD', []);
    return box;
  }

  function agentCommits(): string {
    writeFileSync(join(work, 'b.txt'), 'from the box\n');
    git(work, 'add', 'b.txt');
    git(work, 'commit', '-q', '-m', 'box work');
    return git(work, 'rev-parse', 'HEAD');
  }

  it('fetches the box HEAD into box/<name> only, leaving main and the working tree alone', async () => {
    const box = await pushedBox();
    const head = agentCommits();
    git(host, '--no-optional-locks', 'status', '--porcelain');
    const indexMtime = statSync(join(host, '.git', 'index')).mtimeMs;
    const result = await fetchOut(hostShell, box, host, 'feat-1');
    expect(result).toMatchObject({ ref: 'refs/heads/box/feat-1', commits: 1 });
    expect(result.diffstat).toContain('b.txt');
    expect(git(host, 'rev-parse', 'refs/heads/box/feat-1')).toBe(head);
    expect(git(host, 'rev-parse', 'main')).toBe(base);
    expect(git(host, '--no-optional-locks', 'status', '--porcelain')).toBe('');
    expect(statSync(join(host, '.git', 'index')).mtimeMs).toBe(indexMtime);
    expect(readdirSync(join(host, '.git')).filter((f) => f.startsWith('box-'))).toEqual([]);
  });

  it('writes only box/<name>, whatever refs the bundle names', async () => {
    await pushedBox();
    const attacker = attackerRepo();
    git(attacker, 'branch', 'refs/heads/main');
    git(attacker, 'tag', 'v1');
    const bundle = gitBytes(attacker, 'bundle', 'create', '-', 'HEAD', 'main', 'refs/heads/refs/heads/main', 'v1', `^${base}`);
    const { header, pack } = splitBundle(bundle);
    expect(header).toContain('refs/heads/refs/heads/main');
    const spliced = Buffer.concat([Buffer.from(header.replace('refs/heads/refs/heads/main', '../../x')), pack]);
    const before = refs(host);
    await fetchOut(hostShell, hostileBox(spliced), host, 'feat-1');
    const added = refs(host).split('\n').filter((line) => !before.split('\n').includes(line));
    expect(added).toEqual([`refs/heads/box/feat-1 ${git(attacker, 'rev-parse', 'HEAD')}`]);
    expect(git(host, 'rev-parse', 'main')).toBe(base);
  });

  it('refuses a bundle with a corrupt object, through fsck, and writes no ref', async () => {
    await pushedBox();
    const attacker = attackerRepo();
    const tree = git(attacker, 'rev-parse', 'HEAD^{tree}');
    const body = `tree ${tree}\nparent ${base}\nauthor no email here\ncommitter x <x@x> 1 +0000\n\nbad\n`;
    const bad = execFileSync('git', ['-C', attacker, 'hash-object', '--literally', '-t', 'commit', '-w', '--stdin'], { env: cleanEnv, input: body })
      .toString()
      .trim();
    git(attacker, 'update-ref', 'HEAD', bad);
    const before = refs(host);
    await expect(fetchOut(hostShell, hostileBox(gitBytes(attacker, 'bundle', 'create', '-', 'HEAD', `^${base}`)), host, 'feat-1')).rejects.toThrow(/index-pack.*missingEmail/s);
    expect(refs(host)).toBe(before);
  });

  it('never runs hooks, the box repo’s or the host’s', async () => {
    const marker = join(root, 'hook-ran');
    const hook = `#!/bin/sh\necho "$0" >> ${marker}\n`;
    const plant = (dir: string) => {
      for (const name of ['post-checkout', 'post-merge', 'reference-transaction']) writeFileSync(join(dir, name), hook, { mode: 0o755 });
    };
    plant(join(host, '.git', 'hooks'));
    const box = await pushedBox();
    expect(existsSync(marker)).toBe(false);
    plant(join(work, '.git', 'hooks'));
    agentCommits();
    // The box's own commit runs its hooks inside the box; only what runs on the host counts.
    rmSync(marker, { force: true });
    await fetchOut(hostShell, box, host, 'feat-1');
    expect(existsSync(marker)).toBe(false);
  });

  it('refuses a truncated bundle at verification', async () => {
    const box = await pushedBox();
    agentCommits();
    const bundle = (await box.run(`git bundle create - HEAD ^${base}`)).stdout;
    const before = refs(host);
    await expect(fetchOut(hostShell, hostileBox(bundle.subarray(0, bundle.length - 30)), host, 'feat-1')).rejects.toThrow('bundle verify failed');
    expect(refs(host)).toBe(before);
  });

  it('refuses a bundle whose prerequisites the host lacks', async () => {
    await pushedBox();
    const attacker = attackerRepo();
    const missing = git(attacker, 'rev-parse', 'HEAD');
    writeFileSync(join(attacker, 'c.txt'), 'c\n');
    git(attacker, 'add', 'c.txt');
    git(attacker, 'commit', '-q', '-m', 'on top of an unknown commit');
    await expect(fetchOut(hostShell, hostileBox(gitBytes(attacker, 'bundle', 'create', '-', 'HEAD', `^${missing}`)), host, 'feat-1')).rejects.toThrow(
      'bundle verify failed',
    );
  });

  it('refuses a bundle with no HEAD, and one with no new commits', async () => {
    await pushedBox();
    const attacker = attackerRepo();
    await expect(fetchOut(hostShell, hostileBox(gitBytes(attacker, 'bundle', 'create', '-', 'main', `^${base}`)), host, 'feat-1')).rejects.toThrow('no HEAD');
    git(attacker, 'reset', '-q', '--hard', base);
    const before = refs(host);
    await expect(fetchOut(hostShell, hostileBox(gitBytes(attacker, 'bundle', 'create', '-', 'HEAD')), host, 'feat-1')).rejects.toThrow(NoNewCommitsError);
    expect(refs(host)).toBe(before);
  });

  it('refuses an oversize bundle, stopping the box once it passes the cap', async () => {
    const inner = await pushedBox();
    agentCommits();
    const limits: (number | undefined)[] = [];
    const box: BoxExec = { run: (cmd, input, opts) => (limits.push(opts?.maxStdoutBytes), inner.run(cmd, input, opts)) };
    await expect(fetchOut(hostShell, box, host, 'feat-1', { maxBundleBytes: 100 })).rejects.toThrow('bundle larger than 100 bytes');
    expect(limits).toEqual([101]);
    await expect(fetchOut(hostShell, hostileBox(Buffer.alloc(2 * 1024 * 1024)), host, 'feat-1', { maxBundleBytes: 1024 * 1024 })).rejects.toThrow(
      'bundle larger than 1 MB',
    );
  });

  it('bounds every host command\'s output, and names the step whose output overflowed', async () => {
    const box = await pushedBox();
    agentCommits();
    const limits: (number | undefined)[] = [];
    const recording: Shell = { run: (cmd, args, opts) => (limits.push(opts?.maxStdoutBytes), hostShell.run(cmd, args, opts)) };
    await fetchOut(recording, box, host, 'feat-1');
    expect(limits.length).toBeGreaterThan(5);
    expect(limits.every((limit) => typeof limit === 'number' && limit <= 16 * 1024 * 1024)).toBe(true);

    const overflowing: Shell = {
      run: (cmd, args, opts) => (args.includes('list-heads') ? Promise.reject(new OutputLimitError(16 * 1024 * 1024)) : hostShell.run(cmd, args, opts)),
    };
    git(work, 'commit', '-q', '--allow-empty', '-m', 'more');
    await expect(fetchOut(overflowing, box, host, 'feat-1')).rejects.toThrow('git bundle list-heads: output larger than 16 MB');
  });

  it('bounds the diffstat to 200 files', async () => {
    const box = await pushedBox();
    for (let i = 0; i < 250; i++) writeFileSync(join(work, `f${i}.txt`), `${i}\n`);
    git(work, 'add', '.');
    git(work, 'commit', '-q', '-m', 'many files');
    const result = await fetchOut(hostShell, box, host, 'feat-1');
    const lines = result.diffstat.split('\n');
    expect(lines.filter((line) => /^\s*f\d+\.txt\s*\|/.test(line))).toHaveLength(200);
    expect(lines.length).toBeLessThanOrEqual(202);
    expect(lines.at(-1)).toMatch(/250 files changed/);
  });

  it('reports no new commits when the box HEAD is still the base', async () => {
    await expect(fetchOut(hostShell, await pushedBox(), host, 'feat-1')).rejects.toThrow(NoNewCommitsError);
  });

  it('moves box/<name> only forward, unless forced', async () => {
    const box = await pushedBox();
    agentCommits();
    await fetchOut(hostShell, box, host, 'feat-1');
    writeFileSync(join(work, 'c.txt'), 'more\n');
    git(work, 'add', 'c.txt');
    git(work, 'commit', '-q', '-m', 'more');
    expect((await fetchOut(hostShell, box, host, 'feat-1')).commits).toBe(2);
    git(work, 'reset', '-q', '--hard', base);
    writeFileSync(join(work, 'd.txt'), 'rewritten\n');
    git(work, 'add', 'd.txt');
    git(work, 'commit', '-q', '-m', 'rewritten');
    const before = refs(host);
    await expect(fetchOut(hostShell, box, host, 'feat-1')).rejects.toThrow('not an ancestor');
    expect(refs(host)).toBe(before);
    await fetchOut(hostShell, box, host, 'feat-1', { force: true });
    expect(git(host, 'rev-parse', 'refs/heads/box/feat-1')).toBe(git(work, 'rev-parse', 'HEAD'));
  });

  it('treats an unreachable box as an error, not as an empty one', async () => {
    const down: BoxExec = { run: async () => ({ code: 255, stdout: Buffer.alloc(0), stderr: 'ssh: connect refused' }) };
    await expect(pushIn(hostShell, down, host, 'feat-1', 'HEAD', [])).rejects.toThrow(/existing repository failed in the box \(exit 255\): ssh: connect refused/);
  });

  it('sweeps temp dirs older than a day from the git dir', async () => {
    const old = join(host, '.git', 'box-stale');
    const fresh = join(host, '.git', 'box-fresh');
    mkdirSync(old);
    mkdirSync(fresh);
    const dayAgo = new Date(Date.now() - 25 * 3600_000);
    utimesSync(old, dayAgo, dayAgo);
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
    utimesSync(fresh, twoHoursAgo, twoHoursAgo);
    const box = await pushedBox();
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    utimesSync(fresh, dayAgo, dayAgo);
    agentCommits();
    await fetchOut(hostShell, box, host, 'feat-1');
    expect(existsSync(fresh)).toBe(false);
  });

  it('forgets the recorded base', async () => {
    await pushedBox();
    await forgetBase(hostShell, host, 'feat-1');
    expect(refs(host)).not.toContain('refs/box-base/feat-1');
    await expect(fetchOut(hostShell, localBox(work), host, 'feat-1')).rejects.toThrow('no base recorded');
  });

  it('refuses a box that was never pushed', async () => {
    await expect(fetchOut(hostShell, localBox(work), host, 'feat-1')).rejects.toThrow('no base recorded');
  });
});

describe('replaceControls', () => {
  it('replaces C0 and C1 controls but keeps newlines and tabs, untrimmed and uncut', () => {
    const long = 'x'.repeat(3000);
    expect(replaceControls(` a\u001b]52;c;Ym94\u0007b\u009bc\nd\te ${long}`)).toBe(` a?]52;c;Ym94?b?c\nd\te ${long}`);
  });

  it('keeps line separators and bidi marks unless asked to replace them', () => {
    const s = 'a b c‪d‮e⁦f⁩g';
    expect(replaceControls(s)).toBe(s);
    expect(replaceControls(s, { layout: true })).toBe('a?b?c?d?e?f?g');
  });
});
