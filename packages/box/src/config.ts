import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface BoxConfig {
  dailyTokenCap: number;
  egressPort: number;
  modelPort: number;
  sshPort: number;
}

export const DEFAULT_CONFIG: Readonly<BoxConfig> = {
  dailyTokenCap: 2_000_000,
  egressPort: 47128,
  modelPort: 47180,
  sshPort: 47122,
};

export const DEFAULT_CONFIG_PATH = join(homedir(), '.config', 'tarfa-box', 'config.json');

const PORT_KEYS = ['egressPort', 'modelPort', 'sshPort'] as const;

export async function loadConfig(path: string = DEFAULT_CONFIG_PATH): Promise<BoxConfig> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_CONFIG };
    throw err;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${path}: invalid JSON`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`${path}: expected a JSON object`);
  }
  const config = { ...DEFAULT_CONFIG, ...(raw as Partial<BoxConfig>) };
  if (!Number.isSafeInteger(config.dailyTokenCap) || config.dailyTokenCap < 0) {
    throw new Error(`${path}: dailyTokenCap must be a non-negative integer`);
  }
  for (const key of PORT_KEYS) {
    const port = config[key];
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`${path}: ${key} must be a port number (1-65535)`);
    }
  }
  return {
    dailyTokenCap: config.dailyTokenCap,
    egressPort: config.egressPort,
    modelPort: config.modelPort,
    sshPort: config.sshPort,
  };
}
