export interface ShellResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

export interface ShellOptions {
  input?: Buffer;
  timeoutMs?: number;
  /** Past this many stdout bytes the command is killed and `run` rejects with `OutputLimitError`. */
  maxStdoutBytes?: number;
  /** The whole environment of the command, replacing the caller's. */
  env?: Readonly<Record<string, string | undefined>>;
  cwd?: string;
}

export interface Shell {
  run(cmd: string, args: readonly string[], opts?: ShellOptions): Promise<ShellResult>;
}

export class OutputLimitError extends Error {
  constructor(readonly limit: number) {
    super(`output passed the ${limit}-byte limit; the command was killed`);
    this.name = 'OutputLimitError';
  }
}
