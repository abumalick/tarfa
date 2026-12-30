import { appendFile, mkdir, open, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { WorkspaceLogEntry, WorkspaceLogPort, WorkspaceLogReader } from '../ports/workspace-log-port';

// Appends closed-workspace records to a JSONL file (default ~/.tarfa/workspace-log.jsonl),
// one self-contained record per line. Append-only, no rotation — matches client-log.jsonl.
export class FileWorkspaceLogStore implements WorkspaceLogPort, WorkspaceLogReader {
  constructor(private readonly filePath: string) {}

  async append(entry: WorkspaceLogEntry): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    // An agent killed mid-append leaves a line with no newline: start on a fresh one, or this
    // record would join it and both would be unreadable.
    const cut = await endsMidLine(this.filePath);
    await appendFile(this.filePath, (cut ? '\n' : '') + JSON.stringify(entry) + '\n', 'utf8');
  }

  async read(): Promise<WorkspaceLogEntry[]> {
    const text = await readFile(this.filePath, 'utf8').catch(() => '');
    return text.split('\n').flatMap((line) => {
      const entry = parseEntry(line);
      return entry ? [entry] : [];
    });
  }
}

async function endsMidLine(path: string): Promise<boolean> {
  const handle = await open(path, 'r').catch(() => undefined);
  if (!handle) return false;
  try {
    const { size } = await handle.stat();
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    await handle.read(last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally {
    await handle.close();
  }
}

function parseEntry(line: string): WorkspaceLogEntry | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const e = value as Record<string, unknown>;
  const strings = [e.id, e.name, e.projectPath, e.machineId, e.reason].every((v) => typeof v === 'string');
  const numbers = [e.createdAt, e.closedAt].every((v) => typeof v === 'number');
  return strings && numbers ? (value as WorkspaceLogEntry) : undefined;
}
