import { spawn } from 'node:child_process';
import { OutputLimitError, type Shell, type ShellOptions, type ShellResult } from '../ports/shell';

const MAX_STDERR_BYTES = 64 * 1024;

export class NodeShell implements Shell {
  run(cmd: string, args: readonly string[], opts: ShellOptions = {}): Promise<ShellResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], timeout: opts.timeoutMs, env: opts.env, cwd: opts.cwd });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let outBytes = 0;
      let errBytes = 0;
      let overflowed = false;
      child.stdout.on('data', (chunk: Buffer) => {
        if (overflowed) return;
        outBytes += chunk.length;
        if (opts.maxStdoutBytes !== undefined && outBytes > opts.maxStdoutBytes) {
          overflowed = true;
          out.length = 0;
          child.kill('SIGKILL');
          return;
        }
        out.push(chunk);
      });
      // A box writes what it likes to stderr: keep only its head.
      child.stderr.on('data', (chunk: Buffer) => {
        const room = MAX_STDERR_BYTES - errBytes;
        if (room > 0) err.push(chunk.subarray(0, room));
        errBytes += chunk.length;
      });
      child.on('error', reject);
      child.on('close', (code, signal) => {
        if (overflowed) {
          reject(new OutputLimitError(opts.maxStdoutBytes!));
          return;
        }
        const dropped = errBytes - MAX_STDERR_BYTES;
        const stderr = Buffer.concat(err).toString('utf8') + (dropped > 0 ? `\n[… ${dropped} bytes dropped]` : '');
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
