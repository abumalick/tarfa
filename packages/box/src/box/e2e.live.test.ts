import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../config';
import { fetchOut, pushIn } from '../git/transfer';
import { NodeShell } from '../infrastructure/node-shell';
import { DEFAULT_USAGE_PATH } from '../model/usage';
import { boxPaths, guestExec, type GuestTarget } from '../vm/vm';
import { boxExecFor, createBox, listBoxes, removeBox, shq } from './boxes';
import { BOX_IMAGE } from './container-args';

// Claude Code in a real box finishes a small task through the model proxy, with no key in the box,
// and its commit comes out to the host. Spends real tokens: run it once, by hand.
const live = process.env.TARFA_BOX_LIVE === '1';
const shell = new NodeShell();
// Distinctive, so the test never removes a box of the user's.
const NAME = 'tarfa-e2e-live';
const CONTAINER = `box-${NAME}`;
// An Anthropic credential: sk-ant-<kind><version>-<long secret>, e.g. an API key sk-ant-api03-… or an OAuth token sk-ant-oat01-….
const KEY_SHAPE = 'sk-ant-[a-z]+[0-9]*-[A-Za-z0-9_-]{32,}';
let target: GuestTarget;
let repo: string;
let base: string;
let testsBefore: number;

const PROMPT = [
  'Add a boolean column `done` (NOT NULL, default false) to the todos table in schema.sql.',
  'Add a `markDone(client, id)` function to todos.js and export it, and add a test for it in test/todos.test.js.',
  'Postgres is already running through docker compose. Run `npm test` until it passes, then commit your change with git.',
].join(' ');

const FIXTURE: Record<string, string> = {
  'package.json': JSON.stringify(
    { name: 'todo-fixture', private: true, scripts: { test: 'node --test' }, dependencies: { pg: '^8.13.0' } },
    null,
    2,
  ),
  '.gitignore': 'node_modules/\npackage-lock.json\n',
  'compose.yaml': `services:
  db:
    image: postgres:17-alpine
    environment:
      POSTGRES_HOST_AUTH_METHOD: trust
    ports:
      - "5432:5432"
    healthcheck:
      test: ["CMD", "pg_isready", "-U", "postgres"]
      interval: 1s
      retries: 60
`,
  'schema.sql': 'CREATE TABLE IF NOT EXISTS todos (\n  id serial PRIMARY KEY,\n  title text NOT NULL\n);\n',
  'todos.js': `const { readFileSync } = require('node:fs');
const { join } = require('node:path');

async function setup(client) {
  await client.query(readFileSync(join(__dirname, 'schema.sql'), 'utf8'));
}

async function addTodo(client, title) {
  const { rows } = await client.query('INSERT INTO todos (title) VALUES ($1) RETURNING *', [title]);
  return rows[0];
}

async function listTodos(client) {
  const { rows } = await client.query('SELECT * FROM todos ORDER BY id');
  return rows;
}

module.exports = { setup, addTodo, listTodos };
`,
  'test/todos.test.js': `const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { Client } = require('pg');
const { setup, addTodo, listTodos } = require('../todos');

const client = new Client({ connectionString: 'postgres://postgres@127.0.0.1:5432/postgres' });

before(async () => {
  await client.connect();
  await client.query('DROP TABLE IF EXISTS todos');
  await setup(client);
});

after(() => client.end());

test('adds and lists todos', async () => {
  await addTodo(client, 'write a test');
  const todos = await listTodos(client);
  assert.strictEqual(todos.length, 1);
  assert.strictEqual(todos[0].title, 'write a test');
});
`,
};

// The suite also runs inside git hooks, which export GIT_DIR / GIT_INDEX_FILE.
const gitEnv: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

function git(...args: string[]): string {
  return execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], { env: gitEnv }).toString().trim();
}

/** The test count node:test reports. */
function testCount(out: string): number {
  const match = /^(?:ℹ|#) tests (\d+)$/m.exec(out);
  if (!match) throw new Error(`no test count in: ${out}`);
  return Number(match[1]);
}

function usageToday(): number {
  const day = new Date().toISOString().slice(0, 10);
  try {
    return (JSON.parse(readFileSync(DEFAULT_USAGE_PATH, 'utf8')) as Record<string, number>)[day] ?? 0;
  } catch {
    return 0;
  }
}

/** Runs in the box, as `agent` in /work or as root, with its own timeout. */
async function inBox(cmd: string, timeoutMs: number, user = 'agent'): Promise<{ code: number; out: string }> {
  const argv = ['docker', 'exec', '-u', user, '-w', '/work', CONTAINER, 'bash', '-lc', cmd];
  const r = await guestExec(shell, target, `sudo ${argv.map(shq).join(' ')}`, undefined, timeoutMs);
  return { code: r.code, out: `${r.stdout.toString()}${r.stderr}`.trim() };
}

async function removeTestBox(): Promise<void> {
  if ((await listBoxes(shell, target)).some((b) => b.name === NAME)) await removeBox(shell, target, NAME);
}

describe.skipIf(!live)('Claude Code in a box (live)', () => {
  beforeAll(async () => {
    target = { paths: boxPaths(), sshPort: (await loadConfig()).sshPort };
    const image = await guestExec(shell, target, `sudo docker image inspect ${BOX_IMAGE} >/dev/null`);
    expect(image.code, 'run `pnpm box vm up` and `pnpm box image build` first').toBe(0);
    await removeTestBox();

    repo = mkdtempSync(join(tmpdir(), 'tarfa-box-e2e-'));
    for (const [path, text] of Object.entries(FIXTURE)) {
      mkdirSync(join(repo, path, '..'), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
    execFileSync('git', ['init', '-q', '-b', 'main', repo], { env: gitEnv });
    git('add', '.');
    git('commit', '-q', '-m', 'Todo list on Postgres');
    base = git('rev-parse', 'HEAD');

    await createBox(shell, target, { name: NAME });
    let up = await inBox('docker info >/dev/null', 30_000);
    for (let i = 0; i < 60 && up.code !== 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      up = await inBox('docker info >/dev/null', 30_000);
    }
    expect(up.code, `nested dockerd: ${up.out}`).toBe(0);
    // No brief: the interactive claude starts idle, so it does not work the task beside `claude -p`.
    await pushIn(shell, boxExecFor(shell, target, NAME), repo, NAME, 'HEAD', [], {
      launch: { brief: '', model: 'sonnet', name: 'e2e-live', notes: 'Commit your work with git.' },
    });

    // Done before claude runs, so its turns go to the task and not to downloads.
    const prepared = await inBox('npm install --no-audit --no-fund && docker compose up -d --wait --quiet-pull && npm test', 20 * 60_000);
    expect(prepared.code, `fixture setup in the box: ${prepared.out}`).toBe(0);
    testsBefore = testCount(prepared.out);
  }, 30 * 60_000);

  afterAll(async () => {
    if (target) await removeTestBox();
    if (repo) rmSync(repo, { recursive: true, force: true });
  }, 120_000);

  it('finishes the task, and the commit comes out to the host', async () => {
    const before = usageToday();
    const started = Date.now();
    const run = await inBox(`claude -p ${shq(PROMPT)} --model sonnet --max-turns 30 --dangerously-skip-permissions`, 30 * 60_000);
    console.log(`claude took ${Math.round((Date.now() - started) / 1000)} s, exit ${run.code}:\n${run.out}`);
    expect(run.code, run.out).toBe(0);

    // Everything the agent changed is in its commits.
    const status = await inBox('git status --porcelain', 60_000);
    expect(status, 'the box work tree is clean after the run').toEqual({ code: 0, out: '' });

    const result = await fetchOut(shell, boxExecFor(shell, target, NAME), repo, NAME);
    console.log(`${result.ref}: ${result.commits} commit(s)\n${git('log', '--oneline', result.ref, '-3')}\n${result.diffstat}`);
    expect(result.commits).toBeGreaterThanOrEqual(1);
    const oid = git('rev-parse', '--verify', `refs/heads/box/${NAME}^{commit}`);
    expect(oid).toMatch(/^[0-9a-f]{40}$/);
    const changed = git('diff', '--name-only', base, oid).split('\n');
    expect(changed, 'files the commit changed').toEqual(expect.arrayContaining(['schema.sql', 'test/todos.test.js']));
    expect(git('show', `${oid}:schema.sql`), 'the fetched schema').toMatch(/\bdone\b/);

    // The fetched commit itself passes, with more tests than before: a clean checkout of it in the
    // box, not the work tree the agent left.
    const verify = await inBox(
      `rm -rf /tmp/verify && git clone -q /work /tmp/verify && cd /tmp/verify && git checkout -q --detach ${oid} && ln -s /work/node_modules node_modules && npm test`,
      5 * 60_000,
    );
    expect(verify.code, `npm test on ${oid}: ${verify.out}`).toBe(0);
    const testsAfter = testCount(verify.out);
    console.log(`tests before the run: ${testsBefore}, on the fetched commit: ${testsAfter}`);
    expect(testsAfter).toBeGreaterThan(testsBefore);

    // The proxy records a request's tokens once its response has closed.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const spent = usageToday() - before;
    console.log(`tokens counted by the model proxy for this run: ${spent}`);
    expect(spent).toBeGreaterThan(0);
  }, 40 * 60_000);

  it('holds no API key anywhere in the box', async () => {
    // Root reads what the agent cannot: PID 1's environment and every process's.
    const work = await inBox(`grep -rlE ${shq(KEY_SHAPE)} /work`, 5 * 60_000, 'root');
    expect(work.code, `sk-ant- under /work: ${work.out}`).toBe(1);

    // Counts only: a key must never reach the test output.
    const init = await inBox(
      `e=$(tr '\\0' '\\n' </proc/1/environ); echo "placeholder=$(grep -cxE 'CLAUDE_CODE_OAUTH_TOKEN=${NAME}\\.[0-9a-f]{64}' <<<"$e") prefix=$(grep -c sk-ant- <<<"$e")"`,
      30_000,
      'root',
    );
    expect(init.out, 'positive control: PID 1 has its box token').toMatch(/\bplaceholder=1\b/);
    expect(/\bprefix=0\b/.test(init.out), 'no sk-ant- in PID 1 environment').toBe(true);

    // The interactive claude that pushIn's launch data started in the tmux session, with its flags.
    const argv = await inBox(`for p in $(pgrep -x claude); do tr '\\0' ' ' </proc/$p/cmdline; echo; done`, 30_000, 'root');
    expect(argv.out).toContain('--model sonnet --name e2e-live --append-system-prompt Commit your work with git.');
    expect(await inBox('test ! -e /work/.box && test -e /home/agent/.tarfa-box/started', 30_000), 'launch data out of /work, and used').toEqual({ code: 0, out: '' });
    const procs = await inBox(
      `n=0; for p in $(pgrep -x claude); do n=$((n+1)); if tr '\\0' '\\n' </proc/$p/environ | grep -q sk-ant-; then echo "key in $p"; fi; done; echo "inspected=$n"`,
      30_000,
      'root',
    );
    expect(procs.out).not.toContain('key in');
    expect(Number(/inspected=(\d+)/.exec(procs.out)?.[1]), `claude processes: ${procs.out}`).toBeGreaterThanOrEqual(1);

    // Claude Code's binary, and the docs of plugins it can install, mention placeholder keys
    // ("sk-ant-api03-x"): log them, cut short, and fail only on the shape of a real key.
    const mentions = await inBox("grep -rhoE 'sk-ant-[a-z]*[0-9]*(-.)?' /work /home/agent | sort | uniq -c", 5 * 60_000, 'root');
    console.log(`sk-ant- mentions under /work and /home/agent:\n${mentions.out}`);
    const home = await inBox(`grep -rlE ${shq(KEY_SHAPE)} /home/agent`, 5 * 60_000, 'root');
    expect(home.code, `a key in the agent's home: ${home.out}`).toBe(1);

    const env = await guestExec(
      shell,
      target,
      `e=$(sudo docker inspect -f '{{json .Config.Env}}' ${CONTAINER}); echo "placeholder=$(printf %s "$e" | grep -cE 'CLAUDE_CODE_OAUTH_TOKEN=${NAME}\\.[0-9a-f]{64}') prefix=$(printf %s "$e" | grep -c sk-ant-)"`,
    );
    expect(env.stdout.toString(), 'positive control: the container config has its box token').toMatch(/\bplaceholder=1\b/);
    expect(/\bprefix=0\b/.test(env.stdout.toString()), 'no sk-ant- in the container config').toBe(true);
  }, 10 * 60_000);
});
