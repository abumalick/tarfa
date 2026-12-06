import { spawn } from 'node:child_process';
import type { Shell, ShellResult } from '../ports/shell';

export class NodeShell implements Shell {
  run(cmd: string, args: readonly string[], opts: { input?: Buffer; timeoutMs?: number } = {}): Promise<ShellResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], timeout: opts.timeoutMs });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
      child.on('error', reject);
      child.on('close', (code, signal) => {
        const stderr = Buffer.concat(err).toString('utf8');
        resolve({
          code: code ?? 128,
          stdout: Buffer.concat(out),
          stderr: signal ? `${stderr}killed by ${signal}` : stderr,
        });
      });
      // A command that exits without reading its input must not crash the caller with EPIPE.
      child.stdin.on('error', () => {});
      child.stdin.end(opts.input);
    });
  }
}
