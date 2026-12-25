import { join } from 'node:path';
import { STATE_DIR } from '../paths';
import type { Shell, ShellResult } from '../ports/shell';
import { cloudInit } from './cloud-init';
import { NC_PATH, qemuArgs } from './qemu-args';

export const PROXIES_UNIT = 'tarfa-box-proxies';
export const VM_UNIT = 'tarfa-box-vm';
export const BASE_IMAGE_URL =
  'https://cloud-images.ubuntu.com/minimal/releases/noble/release/ubuntu-24.04-minimal-cloudimg-amd64.img';
// Sysbox CE, the boxes' container runtime (image/sysbox.md). The host downloads it, so the VM's
// egress never needs GitHub; bump the version and its SHA-256 together.
export const SYSBOX_VERSION = '0.7.2';
export const SYSBOX_DEB_URL = `https://github.com/nestybox/sysbox/releases/download/v${SYSBOX_VERSION}/sysbox-ce_${SYSBOX_VERSION}.linux_amd64.deb`;
export const SYSBOX_DEB_SHA256 = '50cde0e1124c2f028792ca66ab6b3949730ec38768dca1ef93d669802275ddd9';
const DISK_SIZE = '80G';
const PROXIES_MEMORY_MAX = '1G';
// Every guest connection through a guestfwd forks a host nc: bound them below the user slice's limit.
const VM_TASKS_MAX = 512;
const PROXIES_TASKS_MAX = 256;
// QEMU's own overhead on top of the guest's RAM.
const VM_MEMORY_OVERHEAD_MIB = 1024;
const DEACTIVATING_POLLS = 30;
const QEMU_PATH = '/usr/bin/qemu-system-x86_64';
const DEFAULT_BOOT_TIMEOUT_MS = 30 * 60_000;
const DOWNLOAD_TIMEOUT_SEC = 30 * 60;
const SUMS_TIMEOUT_SEC = 60;
const HTTPS_ONLY = ['--proto', '=https', '--proto-redir', '=https'];
const PROXY_START_TIMEOUT_MS = 30_000;

export interface BoxPaths {
  stateDir: string;
  baseImage: string;
  disk: string;
  seedIso: string;
  seedDir: string;
  key: string;
  knownHosts: string;
  egressSocket: string;
  modelSocket: string;
  /** Each removed box's Claude Code transcripts, as the box left them (`saveSessions`). */
  sessionsDir: string;
  /** One hash per live box: its identity at both proxies (`box/identity.ts`). */
  tokensDir: string;
  /** Each box's role, by box name (`role/role.ts`). */
  boxRolesDir: string;
  /** The CA boxes trust for the hosts the egress proxy brokers (`egress/box-ca.ts`). */
  boxCaDir: string;
  /** The model proxy's record of every request and response, per box and UTC day (`model/traffic.ts`). */
  trafficDir: string;
  /** Each box's live grants, and the record of every run of one (`grant/grant.ts`). */
  grantsDir: string;
  grantLogDir: string;
  /** Each box's grant requests and what became of them, kept by the agent (`box-grant-requests.ts`). */
  grantRequestsDir: string;
  /** Each brokered GitHub request, per box (`egress/github-log.ts`). */
  githubLogDir: string;
}

export function boxPaths(stateDir: string = STATE_DIR): BoxPaths {
  return {
    stateDir,
    baseImage: join(stateDir, 'base.img'),
    disk: join(stateDir, 'vm.qcow2'),
    seedIso: join(stateDir, 'seed.iso'),
    seedDir: join(stateDir, 'seed'),
    key: join(stateDir, 'vm_key'),
    knownHosts: join(stateDir, 'known_hosts'),
    egressSocket: join(stateDir, 'egress.sock'),
    modelSocket: join(stateDir, 'model.sock'),
    sessionsDir: join(stateDir, 'sessions'),
    tokensDir: join(stateDir, 'tokens'),
    boxRolesDir: join(stateDir, 'box-roles'),
    boxCaDir: join(stateDir, 'box-ca'),
    trafficDir: join(stateDir, 'traffic'),
    grantsDir: join(stateDir, 'grants'),
    grantLogDir: join(stateDir, 'grant-log'),
    grantRequestsDir: join(stateDir, 'grant-requests'),
    githubLogDir: join(stateDir, 'github-log'),
  };
}

export interface VmUpConfig {
  sshPort: number;
  memMiB: number;
  cpus: number;
  boxPorts: readonly { host: number; guest: number }[];
  /** Absolute argv the proxies unit runs (the CLI's `proxies` command). */
  proxiesCommand: readonly string[];
  bootTimeoutMs?: number;
  pollMs?: number;
}

export interface GuestTarget {
  paths: BoxPaths;
  sshPort: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function must(shell: Shell, cmd: string, args: readonly string[], opts?: Parameters<Shell['run']>[2]): Promise<ShellResult> {
  const result = await shell.run(cmd, args, opts);
  if (result.code !== 0) throw new Error(`${cmd} ${args[0] ?? ''} failed (exit ${result.code}): ${result.stderr.trim()}`);
  return result;
}

async function exists(shell: Shell, path: string): Promise<boolean> {
  return (await shell.run('test', ['-f', path])).code === 0;
}

async function unitState(shell: Shell, unit: string): Promise<string> {
  return (await shell.run('systemctl', ['--user', 'is-active', unit])).stdout.toString().trim();
}

async function startUnit(
  shell: Shell,
  unit: string,
  properties: readonly string[],
  command: readonly string[],
  pollMs: number,
): Promise<void> {
  let state = await unitState(shell, unit);
  for (let i = 0; state === 'deactivating' && i < DEACTIVATING_POLLS; i++) {
    await sleep(pollMs);
    state = await unitState(shell, unit);
  }
  if (state === 'deactivating') throw new Error(`${unit} is still stopping; try again once it has stopped`);
  if (state === 'active' || state === 'activating') return;
  if (state === 'failed') await shell.run('systemctl', ['--user', 'reset-failed', unit]);
  await must(shell, 'systemd-run', ['--user', `--unit=${unit}`, ...properties.flatMap((p) => ['-p', p]), '--', ...command]);
}

async function ensureBaseImage(shell: Shell, paths: BoxPaths): Promise<void> {
  if (await exists(shell, paths.baseImage)) return;
  const name = BASE_IMAGE_URL.slice(BASE_IMAGE_URL.lastIndexOf('/') + 1);
  const sums = (await must(shell, 'curl', ['-fsSL', ...HTTPS_ONLY, '--max-time', String(SUMS_TIMEOUT_SEC), new URL('SHA256SUMS', BASE_IMAGE_URL).href])).stdout.toString();
  const expected = sums
    .split('\n')
    .map((line) => line.trim().split(/\s+\*?/))
    .find(([, file]) => file === name)?.[0];
  if (!expected || !/^[0-9a-f]{64}$/.test(expected)) throw new Error(`SHA256SUMS has no entry for ${name}`);
  const part = `${paths.baseImage}.part`;
  await must(shell, 'curl', 
    ['-fsSL', ...HTTPS_ONLY, '--max-time', String(DOWNLOAD_TIMEOUT_SEC), '-o', part, BASE_IMAGE_URL],
    { timeoutMs: (DOWNLOAD_TIMEOUT_SEC + 30) * 1000 },
  );
  const actual = (await must(shell, 'sha256sum', [part])).stdout.toString().split(/\s+/)[0];
  if (actual !== expected) {
    await shell.run('rm', ['-f', part]);
    throw new Error(`${name}: SHA256 mismatch (expected ${expected}, got ${actual})`);
  }
  // A backing or external data file would let the image name any host file as its content.
  const info = JSON.parse(
    (await must(shell, 'qemu-img', ['info', '-f', 'qcow2', '--output=json', part])).stdout.toString(),
  ) as { format?: unknown; 'backing-filename'?: unknown; 'full-backing-filename'?: unknown; 'format-specific'?: { data?: { 'data-file'?: unknown } } };
  const refusal =
    info.format !== 'qcow2'
      ? 'it is not qcow2'
      : 'backing-filename' in info || 'full-backing-filename' in info
        ? 'it has a backing file'
        : info['format-specific']?.data?.['data-file'] !== undefined
          ? 'it has an external data file'
          : undefined;
  if (refusal) {
    await shell.run('rm', ['-f', part]);
    throw new Error(`${name}: refusing the base image: ${refusal}`);
  }
  await must(shell, 'mv', [part, paths.baseImage]);
}

async function verifySysboxDeb(shell: Shell, path: string): Promise<void> {
  const actual = (await must(shell, 'sha256sum', [path])).stdout.toString().split(/\s+/)[0];
  if (actual !== SYSBOX_DEB_SHA256) {
    await shell.run('rm', ['-f', path]);
    throw new Error(`Sysbox ${SYSBOX_VERSION}: SHA256 mismatch (expected ${SYSBOX_DEB_SHA256}, got ${actual})`);
  }
}

async function ensureSysbox(shell: Shell, target: GuestTarget): Promise<void> {
  // A failed postinst leaves the package half-configured with its version set: check the status too.
  const installed = await guestExec(shell, target, "dpkg-query -W -f='${Status} ${Version}' sysbox-ce", undefined, 30_000);
  if (installed.code === 0 && installed.stdout.toString().trim() === `install ok installed ${SYSBOX_VERSION}.linux`) return;
  // The installer restarts Docker and refuses while any container exists, leaving the package half-configured.
  const ps = await guestExec(shell, target, 'sudo docker ps -aq', undefined, 30_000);
  if (ps.code !== 0) throw new Error(`docker ps failed (exit ${ps.code}): ${ps.stderr.trim()}`);
  const containers = ps.stdout.toString().split('\n').filter((line) => line.trim() !== '').length;
  if (containers > 0) {
    throw new Error(`${containers} container${containers === 1 ? '' : 's'} exist${containers === 1 ? 's' : ''} in the VM; remove them with \`pnpm box rm <name>\` before Sysbox can install`);
  }
  const deb = join(target.paths.stateDir, SYSBOX_DEB_URL.slice(SYSBOX_DEB_URL.lastIndexOf('/') + 1));
  if (!(await exists(shell, deb))) {
    const part = `${deb}.part`;
    await must(shell, 'curl',
      ['-fsSL', ...HTTPS_ONLY, '--max-time', String(DOWNLOAD_TIMEOUT_SEC), '-o', part, SYSBOX_DEB_URL],
      { timeoutMs: (DOWNLOAD_TIMEOUT_SEC + 30) * 1000 },
    );
    await verifySysboxDeb(shell, part);
    await must(shell, 'mv', [part, deb]);
  }
  // Checked again on every install: the cached file may have changed since it was downloaded.
  await verifySysboxDeb(shell, deb);
  const bytes = (await must(shell, 'cat', [deb])).stdout;
  // Its dependencies come from the Ubuntu archive through apt's proxy.
  const install = [
    'set -e',
    'f=$(mktemp --suffix=.deb)',
    'trap \'rm -f "$f"\' EXIT',
    'cat >"$f"',
    'sudo DEBIAN_FRONTEND=noninteractive apt-get install -y "$f"',
    "sudo docker info --format '{{json .Runtimes}}' | grep -q sysbox-runc",
  ].join('\n');
  const result = await guestExec(shell, target, install, bytes);
  if (result.code !== 0) {
    const output = `${result.stdout.toString()}${result.stderr}`.trim().split('\n').slice(-12).join('\n');
    throw new Error(`Sysbox install failed (exit ${result.code}):\n${output}`);
  }
}

async function ensureKey(shell: Shell, paths: BoxPaths): Promise<string> {
  if (!(await exists(shell, paths.key))) {
    await must(shell, 'ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'tarfa-box', '-f', paths.key]);
  }
  return (await must(shell, 'cat', [`${paths.key}.pub`])).stdout.toString().trim();
}

async function ensureSeed(shell: Shell, paths: BoxPaths, sshPubKey: string): Promise<void> {
  if (await exists(shell, paths.seedIso)) return;
  const { userData, metaData } = cloudInit({ sshPubKey });
  const userDataPath = join(paths.seedDir, 'user-data');
  const metaDataPath = join(paths.seedDir, 'meta-data');
  await must(shell, 'mkdir', ['-p', '-m', '700', paths.seedDir]);
  await must(shell, 'dd', ['status=none', `of=${userDataPath}`], { input: Buffer.from(userData) });
  await must(shell, 'dd', ['status=none', `of=${metaDataPath}`], { input: Buffer.from(metaData) });
  await must(shell, 'genisoimage', ['-quiet', '-output', paths.seedIso, '-volid', 'cidata', '-joliet', '-rock', userDataPath, metaDataPath]);
}

function socketAnswers(shell: Shell, path: string): Promise<boolean> {
  return shell.run(NC_PATH, ['-z', '-U', path], { timeoutMs: 5000 }).then((r) => r.code === 0);
}

async function waitForSocket(shell: Shell, path: string, deadline: number, pollMs: number): Promise<void> {
  for (;;) {
    if (await socketAnswers(shell, path)) return;
    if (Date.now() >= deadline) {
      throw new Error(`proxy socket ${path} did not open; see journalctl --user -u ${PROXIES_UNIT}`);
    }
    await sleep(pollMs);
  }
}

export function sshArgs(target: GuestTarget, timeoutSec: number): string[] {
  return [
    '-F', '/dev/null',
    '-i', target.paths.key,
    '-o', 'IdentitiesOnly=yes',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', `UserKnownHostsFile=${target.paths.knownHosts}`,
    '-o', `ConnectTimeout=${timeoutSec}`,
    '-o', 'LogLevel=ERROR',
    '-p', String(target.sshPort),
    'boxadmin@127.0.0.1',
  ];
}

export function guestExec(
  shell: Shell,
  target: GuestTarget,
  cmd: string,
  input?: Buffer,
  timeoutMs = 10 * 60_000,
  maxStdoutBytes?: number,
): Promise<ShellResult> {
  return shell.run('ssh', [...sshArgs(target, 5), '--', cmd], { input, timeoutMs, maxStdoutBytes });
}

async function waitForGuest(shell: Shell, target: GuestTarget, deadline: number, pollMs: number): Promise<void> {
  for (;;) {
    const probe = await guestExec(shell, target, 'true', undefined, 15_000);
    const state = await unitState(shell, VM_UNIT);
    if (probe.code === 0) {
      if (state === 'active') return;
      throw new Error(`${VM_UNIT} is not running, yet 127.0.0.1:${target.sshPort} answers SSH: another process holds the port`);
    }
    if (state === 'failed') {
      throw new Error(`the VM stopped while booting; see journalctl --user -u ${VM_UNIT}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`SSH on 127.0.0.1:${target.sshPort} did not answer in time: ${probe.stderr.trim()}`);
    }
    await sleep(pollMs);
  }
}

export async function vmUp(shell: Shell, paths: BoxPaths, cfg: VmUpConfig): Promise<void> {
  const kvm = process.platform === 'linux' ? await shell.run('test', ['-r', '/dev/kvm', '-a', '-w', '/dev/kvm']) : undefined;
  if (kvm?.code !== 0) {
    throw new Error('KVM is not available (/dev/kvm): the box needs Linux with KVM and read/write access to /dev/kvm');
  }
  // guestfwd runs nc per guest connection; -N (OpenBSD) passes the guest's half-close on.
  const nc = (await shell.run('test', ['-x', NC_PATH])).code === 0 ? await shell.run(NC_PATH, ['-h']) : undefined;
  if (!nc || !`${nc.stdout.toString()}${nc.stderr}`.includes('OpenBSD netcat')) {
    throw new Error(`${NC_PATH} must be OpenBSD netcat (Debian/Ubuntu package netcat-openbsd)`);
  }
  if ((await shell.run('test', ['-x', QEMU_PATH])).code !== 0) {
    throw new Error(`${QEMU_PATH} not found (Debian/Ubuntu package qemu-system-x86)`);
  }
  const pollMs = cfg.pollMs ?? 1000;
  const deadline = Date.now() + (cfg.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS);

  // Before the proxies start: their sockets live in it.
  await must(shell, 'mkdir', ['-p', paths.stateDir]);
  await must(shell, 'chmod', ['700', paths.stateDir]);
  await startUnit(shell, PROXIES_UNIT, [`MemoryMax=${PROXIES_MEMORY_MAX}`, `TasksMax=${PROXIES_TASKS_MAX}`], cfg.proxiesCommand, pollMs);

  await ensureBaseImage(shell, paths);
  if (!(await exists(shell, paths.disk))) {
    await must(shell, 'qemu-img', ['create', '-f', 'qcow2', '-F', 'qcow2', '-b', paths.baseImage, paths.disk, DISK_SIZE]);
  }
  await ensureSeed(shell, paths, await ensureKey(shell, paths));

  const proxiesDeadline = Date.now() + PROXY_START_TIMEOUT_MS;
  await waitForSocket(shell, paths.egressSocket, proxiesDeadline, pollMs);
  await waitForSocket(shell, paths.modelSocket, proxiesDeadline, pollMs);
  if ((await unitState(shell, PROXIES_UNIT)) !== 'active') {
    throw new Error(`${PROXIES_UNIT} is not running, yet its sockets answer: another process holds them`);
  }

  const args = qemuArgs({
    disk: paths.disk,
    seedIso: paths.seedIso,
    memMiB: cfg.memMiB,
    cpus: cfg.cpus,
    sshPort: cfg.sshPort,
    boxPorts: cfg.boxPorts,
    egressSocket: paths.egressSocket,
    modelSocket: paths.modelSocket,
  });
  await startUnit(
    shell,
    VM_UNIT,
    [
      `MemoryMax=${cfg.memMiB + VM_MEMORY_OVERHEAD_MIB}M`,
      'MemorySwapMax=0',
      `TasksMax=${VM_TASKS_MAX}`,
      `CPUQuota=${cfg.cpus * 100}%`,
    ],
    [QEMU_PATH, ...args],
    pollMs,
  );

  const target = { paths, sshPort: cfg.sshPort };
  await waitForGuest(shell, target, deadline, pollMs);
  const remaining = Math.max(deadline - Date.now(), 1000);
  const init = await guestExec(shell, target, 'cloud-init status --wait', undefined, remaining);
  // 2 is "done with recoverable errors": the guest has no DNS by design, which some modules warn about.
  if (init.code !== 0 && init.code !== 2) {
    throw new Error(`cloud-init failed (exit ${init.code}): ${init.stdout.toString().trim()} ${init.stderr.trim()}`);
  }
  await ensureSysbox(shell, target);
}

export async function vmDown(shell: Shell, target?: GuestTarget): Promise<void> {
  if (target && (await unitState(shell, VM_UNIT)) === 'active') {
    // A clean shutdown first: the overlay disk keeps the VM's state across restarts.
    await guestExec(shell, target, 'sudo systemctl poweroff', undefined, 15_000);
    for (let i = 0; i < 30 && (await unitState(shell, VM_UNIT)) === 'active'; i++) await sleep(1000);
  }
  await shell.run('systemctl', ['--user', 'stop', VM_UNIT]);
  await shell.run('systemctl', ['--user', 'stop', PROXIES_UNIT]);
}

export async function vmStatus(shell: Shell): Promise<{ active: boolean; rssMiB?: number }> {
  const show = (await shell.run('systemctl', ['--user', 'show', VM_UNIT, '-p', 'ActiveState', '-p', 'MainPID'])).stdout.toString();
  const field = (name: string) => new RegExp(`^${name}=(.*)$`, 'm').exec(show)?.[1]?.trim();
  if (field('ActiveState') !== 'active') return { active: false };
  const pid = Number(field('MainPID'));
  if (!Number.isInteger(pid) || pid <= 0) return { active: true };
  const ps = await shell.run('ps', ['-o', 'rss=', '-p', String(pid)]);
  const rssKiB = Number(ps.stdout.toString().trim());
  return ps.code === 0 && Number.isFinite(rssKiB) && rssKiB > 0 ? { active: true, rssMiB: Math.round(rssKiB / 1024) } : { active: true };
}
