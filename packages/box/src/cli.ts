import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { attachCommand, boxExecFor, buildImage, createBox, listBoxes, removeBox } from './box/boxes';
import { BOX_IMAGE, parseCpus, parseMemMiB } from './box/container-args';
import { boxOfToken } from './box/identity';
import { parseBoxName } from './box/name';
import { saveSessions } from './box/sessions';
import { loadConfig } from './config';
import { DEFAULT_ALLOWLIST, readAllowlistExtras } from './egress/default-allowlist';
import { startEgressProxy } from './egress/proxy';
import { fetchOut, forgetBase, parseExtra, pushIn, requireAbsolute, type Extra } from './git/transfer';
import { NodeShell } from './infrastructure/node-shell';
import { startModelProxy } from './model/proxy';
import { readKeyFile } from './model/key-file';
import { FileTrafficLog } from './model/traffic';
import { FileUsageStore } from './model/usage';
import { CONFIG_DIR } from './paths';
import { ensureBoxCa, type BoxCa } from './egress/box-ca';
import { githubLog } from './egress/github-log';
import { GITHUB_TOKEN_FILE, giveGrant, githubAuthorization, grantsOfBox, loadRole, requireBoxRole, roleAllowOf, roleSecretOf, ROLES_DIR } from './role/role';
import { grantRunner, liveGrants, revokeGrant } from './grant/grant';
import { buildRecipeImage, loadRecipes, recipeFor, recipeImage, runSeed, type Recipe } from './recipe/recipe';
import { DEFAULT_VM_RESOURCES } from './vm/qemu-args';
import { boxPaths, vmDown, vmStatus, vmUp, type GuestTarget } from './vm/vm';

const USAGE = 'usage: pnpm box vm up|down|status\n       pnpm box image build [--recipe <recipe>]\n       pnpm box create <name> [--recipe <recipe>] [--mem 2g] [--cpus 2]\n       pnpm box ls | attach <name>\n       pnpm box rm <name> [--discard-sessions]   (saves its Claude sessions first; refuses when that fails)\n       pnpm box exec <name> -- <command…>\n       pnpm box push <name> --repo <path> [--ref HEAD] [--extra host:box …] [--brief-file <path>] [--model <model>] [--name <session>] [--force]\n       pnpm box fetch <name> --repo <path> [--force]\n       pnpm box fetch <name> --repo <path> --forget   (drops the recorded base; run it after pnpm box rm)\n       pnpm box grant <name> <grant> [--minutes N]   (gives the box one of its role\'s grants)\n       pnpm box revoke <name> <grant> | grants <name>\n       pnpm box proxies   (foreground; what the tarfa-box-proxies unit runs)';
const KEY_PATH = join(CONFIG_DIR, 'anthropic-key');
const SUBSCRIPTION_TOKEN_PATH = join(CONFIG_DIR, 'claude-oauth-token');
const UPSTREAM = new URL('https://api.anthropic.com');

function proxiesCommand(): string[] {
  // tsx as a loader in the one node process, so systemd's SIGTERM reaches the proxies' own handler.
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href;
  return [process.execPath, '--import', tsx, fileURLToPath(import.meta.url), 'proxies'];
}

async function runProxies(): Promise<void> {
  const config = await loadConfig();
  const paths = boxPaths();
  const identify = (token: string) => boxOfToken(paths.tokensDir, token);
  const warn = (w: string) => process.stderr.write(`tarfa-box egress: ${w}\n`);
  const secret = roleSecretOf({ rolesDir: ROLES_DIR, recordsDir: paths.boxRolesDir, warn });
  // Without openssl the proxies still run, with no broker: boxes keep their egress and the model.
  let ca: BoxCa | undefined;
  try {
    ca = ensureBoxCa(paths.boxCaDir);
  } catch (error) {
    warn(`no broker CA (${error instanceof Error ? error.message : String(error)}); GitHub is not brokered`);
  }
  const roleAllow = roleAllowOf({ rolesDir: ROLES_DIR, recordsDir: paths.boxRolesDir, warn });
  const egress = await startEgressProxy({
    socketPath: paths.egressSocket,
    list: (box) => [...DEFAULT_ALLOWLIST, ...readAllowlistExtras(), ...roleAllow(box)],
    log: (e) => process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), ...e })}\n`),
    identify,
    broker: ca && {
      authorization: (box, host) => {
        const token = secret(box, GITHUB_TOKEN_FILE);
        return token === undefined ? undefined : githubAuthorization(host, token);
      },
      leaf: (host) => ca.leaf(host),
      record: githubLog(paths.githubLogDir, () => new Date(), warn),
    },
    grant: grantRunner({
      grantsOf: (box) => grantsOfBox({ rolesDir: ROLES_DIR, recordsDir: paths.boxRolesDir }, box, warn),
      grantsDir: paths.grantsDir,
      logDir: paths.grantLogDir,
      now: () => new Date(),
    }),
  });
  const model = await startModelProxy({
    socketPath: paths.modelSocket,
    upstream: UPSTREAM,
    readKey: () => readKeyFile(KEY_PATH),
    readSubscriptionToken: () => readKeyFile(SUBSCRIPTION_TOKEN_PATH),
    dailyTokenCap: config.dailyTokenCap,
    usage: new FileUsageStore(),
    now: () => new Date(),
    identify,
    traffic: new FileTrafficLog(paths.trafficDir),
    log: (e) => process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), model: e })}\n`),
  });
  process.stdout.write(`tarfa-box proxies: egress ${egress.socketPath}, model ${model.socketPath}\n`);
  // The model proxy reads each credential per request and answers 503 while it is refused: say why once, up front.
  for (const [what, path] of [['API key (API-key clients)', KEY_PATH], ['subscription token (Claude Code)', SUBSCRIPTION_TOKEN_PATH]] as const) {
    await readKeyFile(path).catch((error: unknown) => {
      process.stderr.write(`tarfa-box proxies: warning: the model proxy cannot use its ${what}: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  }
  const stop = () => {
    // Open tunnels can keep close() waiting; the unit is stopping either way.
    setTimeout(() => process.exit(0), 5000).unref();
    void Promise.all([egress.close(), model.close()]).finally(() => process.exit(0));
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

async function runVm(action: string | undefined): Promise<void> {
  const shell = new NodeShell();
  const config = await loadConfig();
  const paths = boxPaths();
  switch (action) {
    case 'up':
      await vmUp(shell, paths, {
        ...DEFAULT_VM_RESOURCES,
        sshPort: config.sshPort,
        boxPorts: [],
        proxiesCommand: proxiesCommand(),
      });
      console.log(`box VM up; ssh port 127.0.0.1:${config.sshPort}`);
      return;
    case 'down':
      await vmDown(shell, { paths, sshPort: config.sshPort });
      console.log('box VM and proxies stopped');
      return;
    case 'status': {
      const status = await vmStatus(shell);
      console.log(status.active ? `active${status.rssMiB === undefined ? '' : `, RSS ${status.rssMiB} MiB`}` : 'inactive');
      return;
    }
    default:
      throw new Error(USAGE);
  }
}

async function guestTarget(): Promise<GuestTarget> {
  return { paths: boxPaths(), sshPort: (await loadConfig()).sshPort };
}

function recipeNamed(name: string): Recipe {
  const recipe = loadRecipes().find((r) => r.name === name);
  if (recipe === undefined) throw new Error(`no recipe ${JSON.stringify(name)} under ~/.config/tarfa-box/projects`);
  return recipe;
}

async function runImage(args: string[]): Promise<void> {
  const recipeName = option(args, '--recipe');
  const [action, ...rest] = args;
  if (action !== 'build' || rest.length > 0) throw new Error(USAGE);
  const shell = new NodeShell();
  if (recipeName !== undefined) {
    const recipe = recipeNamed(recipeName);
    const started = Date.now();
    await buildRecipeImage(shell, await guestTarget(), recipe);
    console.log(`image ${recipeImage(recipe)} built in ${Math.round((Date.now() - started) / 1000)} s`);
    return;
  }
  const context = fileURLToPath(new URL('../image', import.meta.url));
  const tar = await shell.run('tar', ['-C', context, '-c', 'Dockerfile', 'entrypoint.sh', 'claude.json', 'grant-ssh.cjs']);
  if (tar.code !== 0) throw new Error(`tar failed: ${tar.stderr.trim()}`);
  const started = Date.now();
  await buildImage(shell, await guestTarget(), tar.stdout);
  console.log(`image ${BOX_IMAGE} built in ${Math.round((Date.now() - started) / 1000)} s`);
}

function option(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const value = args[i + 1];
  if (value === undefined) throw new Error(`${name} needs a value`);
  args.splice(i, 2);
  return value;
}

function flag(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i >= 0) args.splice(i, 1);
  return i >= 0;
}

/** The CLI's environment for a seed: tarfa settings stay out of it. */
function seedEnv(): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('TARFA_')));
}

async function runPush(args: string[]): Promise<void> {
  const repo = option(args, '--repo');
  const ref = option(args, '--ref') ?? 'HEAD';
  const force = flag(args, '--force');
  const briefFile = option(args, '--brief-file');
  const model = option(args, '--model');
  const session = option(args, '--name');
  const extras: Extra[] = [];
  for (let spec = option(args, '--extra'); spec !== undefined; spec = option(args, '--extra')) extras.push(parseExtra(spec));
  const [name, ...rest] = args;
  if (name === undefined || repo === undefined || rest.length > 0) throw new Error(USAGE);
  parseBoxName(name);
  requireAbsolute(repo, 'repo');
  if (briefFile !== undefined) requireAbsolute(briefFile, 'brief file');
  const shell = new NodeShell();
  const recipe = recipeFor(repo, loadRecipes());
  requireBoxRole((await guestTarget()).paths.boxRolesDir, parseBoxName(name), recipe?.role);
  if (recipe?.seed !== undefined) {
    console.log(`running seed of recipe ${recipe.name}`);
    extras.push(...(await runSeed(shell, recipe, repo, seedEnv())));
  }
  const launch = {
    brief: briefFile === undefined ? '' : await readFile(briefFile, 'utf8'),
    model,
    name: session,
    notes: recipe?.notes === undefined ? undefined : await readFile(recipe.notes, 'utf8'),
  };
  await pushIn(shell, boxExecFor(shell, await guestTarget(), parseBoxName(name)), repo, name, ref, extras, { force, launch });
  console.log(`pushed ${ref} into box ${name}${recipe ? ` (recipe ${recipe.name})` : ''}`);
}

async function runFetch(args: string[]): Promise<void> {
  const repo = option(args, '--repo');
  const force = flag(args, '--force');
  const forget = flag(args, '--forget');
  const [name, ...rest] = args;
  if (name === undefined || repo === undefined || rest.length > 0) throw new Error(USAGE);
  if (forget) {
    await forgetBase(new NodeShell(), repo, name);
    console.log(`forgot the base of box ${name}; box/${name} is kept`);
    return;
  }
  const shell = new NodeShell();
  const result = await fetchOut(shell, boxExecFor(shell, await guestTarget(), parseBoxName(name)), repo, name, { force });
  console.log(`${result.ref}: ${result.commits} new commit${result.commits === 1 ? '' : 's'}\n${result.diffstat}`);
}

async function runGrant(command: 'grant' | 'revoke' | 'grants', args: string[]): Promise<void> {
  const minutes = command === 'grant' ? option(args, '--minutes') : undefined;
  const [name, grant, ...rest] = args;
  if (name === undefined || rest.length > 0 || (command === 'grants') !== (grant === undefined)) throw new Error(USAGE);
  const box = parseBoxName(name);
  const paths = boxPaths();
  const dirs = { rolesDir: ROLES_DIR, recordsDir: paths.boxRolesDir, grantsDir: paths.grantsDir };
  if (command === 'grants') {
    for (const live of await liveGrants(paths.grantsDir, box, new Date())) console.log(`${live.name}\tuntil ${live.expires.toISOString()}`);
  } else if (command === 'revoke') {
    await revokeGrant(paths.grantsDir, box, grant!);
    console.log(`grant ${grant} of box ${box} revoked`);
  } else {
    if (minutes !== undefined && !/^\d+$/.test(minutes)) throw new Error('--minutes takes a whole number');
    const given = await giveGrant(dirs, box, grant!, minutes === undefined ? undefined : Number(minutes), new Date());
    console.log(`box ${box} granted ${grant} (${given.grant.label}) until ${given.expires.toISOString()}`);
  }
}

async function runRm(args: string[]): Promise<void> {
  const discard = flag(args, '--discard-sessions');
  const [name, ...rest] = args;
  if (name === undefined || rest.length > 0) throw new Error(USAGE);
  const shell = new NodeShell();
  const target = await guestTarget();
  if (!discard) {
    const file = await saveSessions(shell, boxExecFor(shell, target, parseBoxName(name)), name, { dir: target.paths.sessionsDir }).catch((error: unknown) => {
      throw new Error(`${error instanceof Error ? error.message : String(error)}; box ${name} kept (--discard-sessions removes it anyway)`);
    });
    console.log(file === undefined ? `box ${name} has no Claude session to save` : `Claude sessions saved to ${file}`);
  }
  await removeBox(shell, target, parseBoxName(name));
  console.log(`box ${name} removed`);
}

async function runCreate(args: string[]): Promise<void> {
  const mem = option(args, '--mem');
  const cpus = option(args, '--cpus');
  const recipeName = option(args, '--recipe');
  const [name, ...rest] = args;
  if (name === undefined || rest.length > 0) throw new Error(USAGE);
  const recipe = recipeName === undefined ? undefined : recipeNamed(recipeName);
  await createBox(new NodeShell(), await guestTarget(), {
    name: parseBoxName(name),
    memMiB: mem === undefined ? recipe?.memMiB : parseMemMiB(mem),
    cpus: cpus === undefined ? recipe?.cpus : parseCpus(cpus),
    image: recipe && recipeImage(recipe),
    role: recipe?.role === undefined ? undefined : loadRole(recipe.role).name,
  });
  console.log(`box ${name} created${recipe?.role ? ` with role ${recipe.role}` : ''}`);
}

async function runExec(args: readonly string[]): Promise<number> {
  const [name, dashes, ...cmd] = args;
  if (name === undefined || dashes !== '--' || cmd.length === 0) throw new Error(USAGE);
  const stdin = process.stdin.isTTY ? undefined : await buffer(process.stdin);
  const result = await boxExecFor(new NodeShell(), await guestTarget(), parseBoxName(name)).run(cmd.join(' '), stdin);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  return result.code;
}

/** The exit code, or undefined for a command that keeps running (the proxies). */
async function main(argv: readonly string[]): Promise<number | undefined> {
  const [command, action, ...rest] = argv;
  switch (command) {
    case 'proxies':
      await runProxies();
      return undefined;
    case 'vm':
      await runVm(action);
      return 0;
    case 'image':
      await runImage(argv.slice(1));
      return 0;
    case 'create':
      await runCreate(argv.slice(1));
      return 0;
    case 'ls':
      for (const box of await listBoxes(new NodeShell(), await guestTarget())) {
        console.log(`${box.name}\t${box.state}\t${box.memMiB} MiB`);
      }
      return 0;
    case 'rm':
      await runRm(argv.slice(1));
      return 0;
    case 'grant':
    case 'revoke':
    case 'grants':
      await runGrant(command, argv.slice(1));
      return 0;
    case 'push':
      await runPush(argv.slice(1));
      return 0;
    case 'fetch':
      await runFetch(argv.slice(1));
      return 0;
    case 'exec':
      return runExec(argv.slice(1));
    case 'attach': {
      if (action === undefined || rest.length > 0) throw new Error(USAGE);
      const [cmd, ...args] = attachCommand(await guestTarget(), parseBoxName(action));
      return spawnSync(cmd!, args, { stdio: 'inherit' }).status ?? 1;
    }
    default:
      throw new Error(USAGE);
  }
}

main(process.argv.slice(2)).then((code) => code === undefined || process.exit(code), (error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
