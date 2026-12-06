export interface ShellResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

export interface Shell {
  run(cmd: string, args: readonly string[], opts?: { input?: Buffer; timeoutMs?: number }): Promise<ShellResult>;
}
