import { homedir } from 'node:os';
import { join } from 'node:path';

/** Settings the operator writes: config.json, allowlist.txt, the API key. */
export const CONFIG_DIR = join(homedir(), '.config', 'tarfa-box');
/** What tarfa-box writes (mode 0700): the VM disk and key, the proxies' sockets, the token usage. */
export const STATE_DIR = join(homedir(), '.local', 'share', 'tarfa-box');
