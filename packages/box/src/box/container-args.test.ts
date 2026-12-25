import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BOX_CA_PATH, BOX_DEFAULTS, BOX_IMAGE, BOX_NO_PROXY, containerArgs, containerEnv, parseCpus, parseMemMiB, type BoxSpec } from './container-args';

const spec: BoxSpec = { name: 'feat-1', ...BOX_DEFAULTS, image: BOX_IMAGE };

function flag(args: readonly string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
}

const token = `feat-1.${'ab'.repeat(32)}`;

function envOf(file: string): Record<string, string> {
  return Object.fromEntries(file.split('\n').filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
}

describe('containerArgs', () => {
  it('runs a detached, named, restartable box with a private cgroup namespace', () => {
    const args = containerArgs(spec);
    expect(args.slice(0, 3)).toEqual(['docker', 'run', '-d']);
    expect(flag(args, '--name')).toBe('box-feat-1');
    expect(flag(args, '--hostname')).toBe('feat-1');
    expect(flag(args, '--restart')).toBe('unless-stopped');
    expect(args).toContain('--cgroupns=private');
    expect(args).toContain('--init');
    expect(flag(args, '--network')).toBe('box-feat-1');
    expect(args.at(-1)).toBe(BOX_IMAGE);
  });

  it('defaults to 2048 MiB, 2 CPUs, 4096 pids and Sysbox', () => {
    expect(BOX_DEFAULTS).toEqual({ memMiB: 2048, cpus: 2, pids: 4096, runtime: 'sysbox' });
    const args = containerArgs(spec);
    expect(flag(args, '--memory')).toBe('2048m');
    expect(flag(args, '--cpus')).toBe('2');
    expect(flag(args, '--pids-limit')).toBe('4096');
  });

  it('makes the memory cap hard: --memory equals --memory-swap', () => {
    const args = containerArgs({ ...spec, memMiB: 1536 });
    expect(flag(args, '--memory')).toBe('1536m');
    expect(flag(args, '--memory-swap')).toBe(flag(args, '--memory'));
  });

  it('points the box at the egress and model proxies, presenting its token to both', () => {
    expect(envOf(containerEnv(token))).toMatchObject({
      HTTP_PROXY: `http://box:${token}@10.0.2.100:3128`,
      HTTPS_PROXY: `http://box:${token}@10.0.2.100:3128`,
      NO_PROXY: '10.0.2.101,localhost,127.0.0.1,::1',
      ANTHROPIC_BASE_URL: 'http://10.0.2.101:80',
      CLAUDE_CODE_OAUTH_TOKEN: token,
    });
  });

  it('reads its environment from stdin, so the token stays off every command line', () => {
    const args = containerArgs(spec);
    expect(flag(args, '--env-file')).toBe('/dev/stdin');
    expect(args).not.toContain('-e');
  });

  it('refuses a token that could break the env file or the proxy URL', () => {
    for (const bad of ['box-proxy', `${token}\nHTTP_PROXY=x`, `feat-1.${'ab'.repeat(31)}@x`, `Feat.${'ab'.repeat(32)}`]) {
      expect(() => containerEnv(bad)).toThrow('malformed box token');
    }
  });

  it('sets no ANTHROPIC_API_KEY, which Claude Code would use instead of the subscription token', () => {
    expect(envOf(containerEnv(token))).not.toHaveProperty('ANTHROPIC_API_KEY');
  });

  it("turns off Claude Code's direct calls home, its updater and its plugin auto-install", () => {
    expect(envOf(containerEnv(token))).toMatchObject({
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
    });
  });

  it("trusts the broker CA in Node too, and gives gh a placeholder the broker replaces, and has git send its proxy credentials up front", () => {
    expect(envOf(containerEnv(token))).toMatchObject({ NODE_EXTRA_CA_CERTS: BOX_CA_PATH, GH_TOKEN: 'tarfa-box-broker', GIT_HTTP_PROXY_AUTHMETHOD: 'basic' });
  });

  it('carries no secret', () => {
    for (const arg of containerArgs(spec)) expect(arg).not.toContain('sk-ant-');
  });

  it('runs under sysbox-runc by default and is privileged only when asked', () => {
    expect(containerArgs(spec)).not.toContain('--privileged');
    expect(flag(containerArgs(spec), '--runtime')).toBe('sysbox-runc');
    const privileged = containerArgs({ ...spec, runtime: 'privileged' });
    expect(privileged).toContain('--privileged');
    expect(privileged).not.toContain('--runtime');
  });

  it('runs the image it is given', () => {
    expect(containerArgs({ ...spec, image: 'tarfa-box-recipe-acme' }).at(-1)).toBe('tarfa-box-recipe-acme');
  });

  it('never pulls the image', () => {
    expect(flag(containerArgs(spec), '--pull')).toBe('never');
  });

  it('refuses an invalid name or cap before building anything', () => {
    expect(() => containerArgs({ ...spec, name: 'a;rm' })).toThrow('invalid box name');
    expect(() => containerArgs({ ...spec, memMiB: 0 })).toThrow('memMiB');
    expect(() => containerArgs({ ...spec, memMiB: 1.5 })).toThrow('memMiB');
    expect(() => containerArgs({ ...spec, cpus: -1 })).toThrow('cpus');
    expect(() => containerArgs({ ...spec, cpus: Number.NaN })).toThrow('cpus');
    expect(() => containerArgs({ ...spec, pids: 0 })).toThrow('pids');
  });
});

describe('parseMemMiB', () => {
  it('reads g and m suffixes', () => {
    expect(parseMemMiB('2g')).toBe(2048);
    expect(parseMemMiB('1536m')).toBe(1536);
    expect(parseMemMiB('1.5g')).toBe(1536);
  });

  it.each(['', '2', '2k', '-1g', '0g', 'g', '1e3m', '2g;rm'])('refuses %j', (s) => {
    expect(() => parseMemMiB(s)).toThrow('invalid memory');
  });
});

describe('parseCpus', () => {
  it('reads a whole or decimal number', () => {
    expect(parseCpus('2')).toBe(2);
    expect(parseCpus('1.5')).toBe(1.5);
  });

  it.each(['', '0', '-1', '1e3', '0x2', '2 ', ' 2', 'Infinity', '.5', '2.'])('refuses %j', (s) => {
    expect(() => parseCpus(s)).toThrow('invalid cpus');
  });
});

describe('entrypoint.sh', () => {
  const entrypoint = readFileSync(fileURLToPath(new URL('../../image/entrypoint.sh', import.meta.url)), 'utf8');

  it('keeps the session after claude exits', () => {
    expect(entrypoint).toContain("'box-entrypoint launch; exec bash -l'");
    expect(entrypoint).not.toMatch(/exec claude/);
  });

  it('launches claude with the argv the control dir gives (entrypoint.test.sh)', () => {
    const test = fileURLToPath(new URL('../../image/entrypoint.test.sh', import.meta.url));
    expect(execFileSync('bash', [test], { encoding: 'utf8' })).toContain('entrypoint.test.sh: ok');
  }, 60_000);

  it("leaves the nested dockerd the box's own proxy environment, with no address of its own", () => {
    expect(entrypoint).not.toMatch(/10\.0\.2\.|NO_PROXY=|no_proxy=/);
    expect(entrypoint).toMatch(/^dockerd --host /m);
  });
});
