import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { WorkspaceLogEntry, WorkspaceLogPort, WorkspaceLogReader } from '../ports/workspace-log-port';

// Appends closed-workspace records to a JSONL file (default ~/.tarfa/workspace-log.jsonl),
// one self-contained record per line. Append-only, no rotation — matches client-log.jsonl.
export class FileWorkspaceLogStore implements WorkspaceLogPort, WorkspaceLogReader {
  constructor(private readonly filePath: string) {}

  async append(entry: WorkspaceLogEntry): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, JSON.stringify(entry) + '\n', 'utf8');
  }

  async read(): Promise<WorkspaceLogEntry[]> {
    const text = await readFile(this.filePath, 'utf8').catch(() => '');
    return text.split('\n').flatMap((line) => {
      const entry = parseEntry(line);
      return entry ? [entry] : [];
    });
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
