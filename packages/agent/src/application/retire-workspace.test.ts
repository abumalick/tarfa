import { describe, expect, it } from 'vitest';
import { collectClosedBox, finishClose, type BoxToCollect } from './retire-workspace';
import type { WorkspaceLogEntry } from '../ports/workspace-log-port';

const entry: WorkspaceLogEntry = {
  id: 'perch-a', name: 'acme', projectPath: '/w/acme', machineId: 'dev', createdAt: 1, closedAt: 2,
  reason: 'closed-by-user', lastStatus: 'finished', claudeSessionId: undefined,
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

describe('finishClose', () => {
  it('reaps the scope and stops the browsers before collecting the box, and collects even when they fail', async () => {
    const order: string[] = [];
    const { workspaceLog } = log();
    await finishClose(
      {
        scopes: { scopeForPid: async () => null, stopScope: async (scope) => void order.push(`stop ${scope}`) },
        browserDiscovery: {
          listSessions: async () => {
            order.push('browsers');
            throw new Error('no agent-browser');
          },
        },
        browserCommands: { start: async () => {}, navigate: async () => {}, back: async () => {}, forward: async () => {}, stop: async () => {}, setViewport: async () => {} },
        boxes: { collect: async () => (order.push('collect'), { fetched: 0, removed: true }) },
        workspaceLog,
      },
      'perch-a',
      { scope: 'tmux-spawn-a.scope', box },
    );
    expect(order).toEqual(['stop tmux-spawn-a.scope', 'browsers', 'collect']);
  });
});
