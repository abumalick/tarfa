import { EGRESS_GUEST_ADDRESS, MODEL_GUEST_ADDRESS } from '../vm/qemu-args';
import { parseBoxName } from './name';

export const BOX_IMAGE = 'tarfa-box-agent';
export const BOX_DEFAULTS = { memMiB: 2048, cpus: 2, pids: 4096, runtime: 'sysbox' } as const;

export const BOX_PROXY = `http://${EGRESS_GUEST_ADDRESS}`;
export const MODEL_HOST = MODEL_GUEST_ADDRESS.split(':')[0]!;
export const BOX_NO_PROXY = `${MODEL_HOST},localhost,127.0.0.1,::1`;

export interface BoxSpec {
  name: string;
  memMiB: number;
  cpus: number;
  pids: number;
  image: string;
  runtime: 'privileged' | 'sysbox';
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}

/** Each box has a bridge of its own, so no box reaches another's ports or sees its traffic. */
export function boxNetwork(name: string): string {
  return `box-${parseBoxName(name)}`;
}

const BOX_TOKEN_RE = /^[a-z][a-z0-9-]{0,30}\.[0-9a-f]{64}$/;

/** Where a box keeps the broker CA, installed by createBox into its system trust as well. */
export const BOX_CA_PATH = '/usr/local/share/ca-certificates/tarfa-box-broker.crt';

/**
 * The box's environment, as a docker env file: `containerArgs` reads it from stdin, so the token
 * never reaches a command line. The token is the box's identity at both proxies (identity.ts).
 */

export function containerEnv(token: string): string {
  if (!BOX_TOKEN_RE.test(token)) throw new Error('malformed box token');
  const proxy = `http://box:${token}@${EGRESS_GUEST_ADDRESS}`;
  const env = {
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    NO_PROXY: BOX_NO_PROXY,
    ANTHROPIC_BASE_URL: `http://${MODEL_GUEST_ADDRESS}`,
    // Puts Claude Code in subscription mode: the model proxy checks it, drops it and adds the real
    // OAuth token on the host. No ANTHROPIC_API_KEY: Claude Code would prefer it over the token.
    CLAUDE_CODE_OAUTH_TOKEN: token,
    // Without these, Claude Code calls api.anthropic.com and other hosts directly, past the model proxy.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    // Otherwise it downloads and installs third-party plugins at its first start.
    CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
    // Node keeps its own roots: the broker's CA is added to them.
    NODE_EXTRA_CA_CERTS: BOX_CA_PATH,
    // gh refuses to run without a token. The egress broker replaces it with the role's, if the role
    // holds one; otherwise GitHub refuses it.
    GH_TOKEN: 'tarfa-box-broker',
    // git waits for a 407 before sending proxy credentials (anyauth), and an anonymous CONNECT gets
    // 403, not 407: without this its traffic is anonymous and never brokered.
    GIT_HTTP_PROXY_AUTHMETHOD: 'basic',
  };
  return Object.entries(env).map(([key, value]) => `${key}=${value}\n`).join('');
}

export function containerArgs(b: BoxSpec): string[] {
  const name = parseBoxName(b.name);
  const mem = `${positiveInteger(b.memMiB, 'memMiB')}m`;
  if (!Number.isFinite(b.cpus) || b.cpus <= 0) throw new Error('cpus must be a positive number');
  return [
    'docker', 'run', '-d',
    '--name', `box-${name}`,
    '--hostname', name,
    '--network', boxNetwork(name),
    '--restart', 'unless-stopped',
    '--pull', 'never',
    // tini as PID 1 reaps the orphans of tmux and the agent and passes signals on to the entrypoint.
    '--init',
    '--cgroupns=private',
    '--memory', mem,
    '--memory-swap', mem,
    '--cpus', String(b.cpus),
    '--pids-limit', String(positiveInteger(b.pids, 'pids')),
    ...(b.runtime === 'sysbox' ? ['--runtime', 'sysbox-runc'] : ['--privileged']),
    '--env-file', '/dev/stdin',
    b.image,
  ];
}

export function parseMemMiB(s: string): number {
  const match = /^(\d+(?:\.\d+)?)([mg])$/.exec(s);
  const mib = match ? Number(match[1]) * (match[2] === 'g' ? 1024 : 1) : Number.NaN;
  if (!Number.isSafeInteger(mib) || mib < 1) throw new Error(`invalid memory: ${JSON.stringify(s)} (e.g. 2g or 1536m)`);
  return mib;
}

export function parseCpus(s: string): number {
  const cpus = /^\d+(\.\d+)?$/.test(s) ? Number(s) : Number.NaN;
  if (!(cpus > 0)) throw new Error(`invalid cpus: ${JSON.stringify(s)} (e.g. 2 or 1.5)`);
  return cpus;
}
