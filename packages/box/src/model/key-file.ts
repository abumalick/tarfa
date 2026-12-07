import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

/** Reads a credential file, refusing a link, or a file another user owns or can read. */
export async function readKeyFile(path: string, uid: number | undefined = process.getuid?.()): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${path} must be a regular file`);
    if (uid !== undefined && info.uid !== uid) throw new Error(`${path} must be owned by uid ${uid}, not ${info.uid}`);
    if ((info.mode & 0o077) !== 0) {
      throw new Error(`${path} must be readable by its owner only (chmod 600); it is mode ${(info.mode & 0o777).toString(8)}`);
    }
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}
