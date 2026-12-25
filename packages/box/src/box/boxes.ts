import type { Shell, ShellResult } from '../ports/shell';
import { MIB } from '../shared';
import { guestExec, sshArgs, type GuestTarget } from '../vm/vm';
import { ensureBoxCa } from '../egress/box-ca';
import { BOX_CA_PATH, BOX_DEFAULTS, BOX_IMAGE, BOX_NO_PROXY, BOX_PROXY, boxNetwork, containerArgs, containerEnv } from './container-args';
import { forgetBoxToken, newBoxToken, saveBoxToken } from './identity';
import { forgetBoxRole, saveBoxRole } from '../role/role';
import { forgetGrants } from '../grant/grant';
import { BoxExistsError, parseBoxName } from './name';

const BUILD_TIMEOUT_MS = 90 * 60_000;
const DEFAULT_MAX_STDOUT_BYTES = 16 * MIB;

export interface BoxExec {
  /**
   * Rejects with `OutputLimitError` once stdout passes `maxStdoutBytes` (16 MiB unless given).
   * `login: false` runs `bash -c` instead of `bash -lc`, so profile output cannot mix into a data stream.
   */
  run(cmd: string, input?: Buffer, opts?: { maxStdoutBytes?: number; login?: boolean }): Promise<ShellResult>;
}

export interface CreateBoxOptions {
  name: string;
  memMiB?: number;
  cpus?: number;
  pids?: number;
  runtime?: 'privileged' | 'sysbox';
  image?: string;
  /** The role it was made for (`role/role.ts`), recorded on the host beside its token. */
  role?: string;
}

/** Quotes one word for the guest's shell. */
export function shq(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

function sudo(argv: readonly string[]): string {
  return `sudo ${argv.map(shq).join(' ')}`;
}

async function mustGuest(
  shell: Shell,
  target: GuestTarget,
  what: string,
  cmd: string,
  input?: Buffer,
  timeoutMs?: number,
): Promise<ShellResult> {
  const result = await guestExec(shell, target, cmd, input, timeoutMs);
  if (result.code !== 0) throw new Error(`${what} failed (exit ${result.code}): ${result.stderr.trim()}`);
  return result;
}

/** `dockerfile` is a path inside the context; the default is its `Dockerfile`. */
export async function buildImage(
  shell: Shell,
  target: GuestTarget,
  contextTar: Buffer,
  opts: { tag?: string; dockerfile?: string } = {},
): Promise<void> {
  // Predefined proxy build args reach RUN steps without being kept in the image.
  const proxyArgs = Object.entries({ HTTP_PROXY: BOX_PROXY, HTTPS_PROXY: BOX_PROXY, NO_PROXY: BOX_NO_PROXY }).flatMap(
    ([key, value]) => ['--build-arg', `${key}=${value}`, '--build-arg', `${key.toLowerCase()}=${value}`],
  );
  const file = opts.dockerfile === undefined ? [] : ['-f', opts.dockerfile];
  const argv = ['docker', 'build', '-t', opts.tag ?? BOX_IMAGE, ...file, ...proxyArgs, '-'];
  await mustGuest(shell, target, 'docker build', sudo(argv), contextTar, BUILD_TIMEOUT_MS);
}

export async function createBox(shell: Shell, target: GuestTarget, opts: CreateBoxOptions): Promise<void> {
  const args = containerArgs({
    name: parseBoxName(opts.name),
    memMiB: opts.memMiB ?? BOX_DEFAULTS.memMiB,
    cpus: opts.cpus ?? BOX_DEFAULTS.cpus,
    pids: opts.pids ?? BOX_DEFAULTS.pids,
    image: opts.image ?? BOX_IMAGE,
    runtime: opts.runtime ?? BOX_DEFAULTS.runtime,
  });
  const names = (await mustGuest(shell, target, 'docker ps', sudo(['docker', 'ps', '-a', '--format', '{{.Names}}']))).stdout.toString().split('\n');
  if (names.includes(`box-${opts.name}`)) throw new BoxExistsError(opts.name);
  const network = boxNetwork(opts.name);
  const made = await guestExec(shell, target, sudo(['docker', 'network', 'create', network]));
  // Left by a create that died before its box ran: no box of this name uses it.
  if (made.code !== 0 && !/already exists/.test(made.stderr)) throw new Error(`docker network create failed (exit ${made.code}): ${made.stderr.trim()}`);
  const token = newBoxToken(opts.name);
  // A create racing this one can take the name between the check and the run: docker refuses it.
  const run = await guestExec(shell, target, sudo(args), Buffer.from(containerEnv(token)));
  if (run.code !== 0 && /Conflict\. The container name .* is already in use/.test(run.stderr)) throw new BoxExistsError(opts.name);
  const dropNetwork = () => guestExec(shell, target, sudo(['docker', 'network', 'rm', network])).catch(() => undefined);
  if (run.code !== 0) {
    await dropNetwork();
    throw new Error(`docker run failed (exit ${run.code}): ${run.stderr.trim()}`);
  }
  // Saved only by the create whose box runs, so a create that lost the name never touches the
  // winner's token or role. They replace those of an earlier box of this name that was removed
  // without forgetting them. The role first: until the token names the box, no record grants anything.
  try {
    await mustGuest(
      shell,
      target,
      'installing the broker CA',
      sudo(['docker', 'exec', '-i', '-u', 'root', `box-${opts.name}`, 'sh', '-c', `cat > ${BOX_CA_PATH} && update-ca-certificates >/dev/null`]),
      Buffer.from(ensureBoxCa(target.paths.boxCaDir).cert),
    );
    if (opts.role === undefined) await forgetBoxRole(target.paths.boxRolesDir, opts.name);
    else await saveBoxRole(target.paths.boxRolesDir, opts.name, opts.role);
    await saveBoxToken(target.paths.tokensDir, opts.name, token);
  } catch (error) {
    await forgetBoxToken(target.paths.tokensDir, opts.name).catch(() => undefined);
    await forgetBoxRole(target.paths.boxRolesDir, opts.name).catch(() => undefined);
    await guestExec(shell, target, sudo(['docker', 'rm', '-f', '-v', `box-${opts.name}`])).catch(() => undefined);
    await dropNetwork();
    throw error;
  }
}

export async function listBoxes(shell: Shell, target: GuestTarget): Promise<{ name: string; state: string; memMiB: number }[]> {
  const ps = sudo(['docker', 'ps', '-aq', '--filter', 'name=^box-']);
  const inspect = sudo(['docker', 'inspect', '--format', '{{.Name}} {{.State.Status}} {{.HostConfig.Memory}}']);
  const out = (await mustGuest(shell, target, 'docker inspect', `set -o pipefail; ${ps} | xargs -r ${inspect}`)).stdout.toString();
  return out.split('\n').flatMap((line) => {
    const match = /^\/box-([a-z][a-z0-9-]*) (\S+) (\d+)$/.exec(line.trim());
    return match ? [{ name: match[1]!, state: match[2]!, memMiB: Math.round(Number(match[3]) / MIB) }] : [];
  });
}

export async function removeBox(shell: Shell, target: GuestTarget, name: string): Promise<void> {
  const box = parseBoxName(name);
  // First, so the box's token names it nowhere before anything else of it goes. A box whose removal
  // then fails is left without its identity: it can only be removed.
  await forgetBoxToken(target.paths.tokensDir, box);
  await forgetBoxRole(target.paths.boxRolesDir, box);
  await forgetGrants(target.paths.grantsDir, box);
  // -v: the box's nested Docker data lives in an anonymous volume.
  await mustGuest(shell, target, 'docker rm', sudo(['docker', 'rm', '-f', '-v', `box-${parseBoxName(name)}`]));
  const gone = await guestExec(shell, target, sudo(['docker', 'network', 'rm', boxNetwork(name)]));
  // A box made before boxes had a network of their own has none.
  if (gone.code !== 0 && !/not found|No such network/.test(gone.stderr)) throw new Error(`docker network rm failed (exit ${gone.code}): ${gone.stderr.trim()}`);
}

export function boxExecFor(shell: Shell, target: GuestTarget, name: string): BoxExec {
  const container = `box-${parseBoxName(name)}`;
  return {
    run: (cmd, input, opts) =>
      guestExec(
        shell,
        target,
        sudo(['docker', 'exec', '-i', '-u', 'agent', '-w', '/work', container, 'bash', opts?.login === false ? '-c' : '-lc', cmd]),
        input,
        undefined,
        opts?.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES,
      ),
  };
}

export function attachCommand(target: GuestTarget, name: string): string[] {
  const container = `box-${parseBoxName(name)}`;
  // docker exec sets no locale, so without -u the client is not UTF-8: tmux turns every
  // non-ASCII character into `_` and draws lines with the ACS charset.
  return ['ssh', '-t', ...sshArgs(target, 5), '--', sudo(['docker', 'exec', '-it', '-u', 'agent', container, 'tmux', '-u', '-L', 'box', 'attach', '-t', 'main'])];
}
