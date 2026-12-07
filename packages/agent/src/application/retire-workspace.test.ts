import { describe, expect, it } from 'vitest';
import { collectClosedBox, type BoxToCollect } from './retire-workspace';
import type { WorkspaceLogEntry } from '../ports/workspace-log-port';

const entry: WorkspaceLogEntry = {
  id: 'perch-a', name: 'acme', projectPath: '/w/acme', machineId: 'dev', createdAt: 1, closedAt: 2,
  reason: 'closed-by-user', lastStatus: 'idle', claudeSessionId: undefined,
};
const box: BoxToCollect = { name: 'acme-1', projectPath: '/w/acme', entry };

function log() {
  const entries: WorkspaceLogEntry[] = [];
  return { entries, workspaceLog: { append: async (e: WorkspaceLogEntry) => void entries.push(e) } };
}

describe('collectClosedBox', () => {
  it('keeps the box and logs why when the agent has no boxes', async () => {
    const { entries, workspaceLog } = log();
    const closed = await collectClosedBox({ workspaceLog }, box);
    expect(closed).toEqual({ name: 'acme-1', fetched: 0, removed: false, error: 'this agent cannot reach boxes' });
    expect(entries).toEqual([{ ...entry, box: closed }]);
  });

  it('keeps the box and logs why when the collect throws', async () => {
    const { entries, workspaceLog } = log();
    const boxes = { collect: async () => Promise.reject(new Error('ssh vanished')) };
    const closed = await collectClosedBox({ boxes, workspaceLog }, box);
    expect(closed).toEqual({ name: 'acme-1', fetched: 0, removed: false, error: 'ssh vanished' });
    expect(entries).toEqual([{ ...entry, box: closed }]);
  });

  it('still answers when the log cannot be written', async () => {
    const boxes = { collect: async () => ({ fetched: 1, removed: true }) };
    const workspaceLog = { append: async () => Promise.reject(new Error('disk full')) };
    expect(await collectClosedBox({ boxes, workspaceLog }, box)).toEqual({ name: 'acme-1', fetched: 1, removed: true });
  });
});
