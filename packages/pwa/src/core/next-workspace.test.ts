import { describe, it, expect } from 'vitest';
import type { Workspace, WorkspaceStatus } from '@tarfa/contracts';
import { nextWorkspace } from './next-workspace';

const ws = (id: string, status: WorkspaceStatus, machineId = 'm'): Workspace => ({
  id,
  name: id,
  machineId,
  projectPath: '/p',
  command: 'bash',
  createdAt: 0,
  lastActivityAt: 0,
  status,
});

describe('nextWorkspace', () => {
  it('takes the one after the active one when the active one still needs you', () => {
    const list = [ws('a', 'needs-feedback'), ws('b', 'needs-feedback'), ws('c', 'needs-feedback')];
    expect(nextWorkspace(list, list[0]!)?.id).toBe('b');
  });

  it('wraps to the top once the active one has gone to work', () => {
    const list = [ws('n1', 'needs-feedback'), ws('n2', 'needs-feedback'), ws('w1', 'working'), ws('a', 'working'), ws('w2', 'working')];
    expect(nextWorkspace(list, list[3]!)?.id).toBe('n1');
  });

  it('cycles past a skipped one instead of bouncing back to it', () => {
    const list = [ws('a', 'needs-feedback'), ws('b', 'needs-feedback'), ws('c', 'needs-feedback')];
    expect(nextWorkspace(list, list[1]!)?.id).toBe('c');
    expect(nextWorkspace(list, list[2]!)?.id).toBe('a');
  });

  it('never picks a working or parked workspace', () => {
    const list = [ws('a', 'needs-feedback'), ws('p', 'parked'), ws('w', 'working')];
    expect(nextWorkspace(list, list[0]!)).toBeNull();
  });

  it('has nothing to offer when the active one is the only candidate', () => {
    expect(nextWorkspace([ws('a', 'needs-feedback')], ws('a', 'needs-feedback'))).toBeNull();
  });

  it('tells apart workspaces with the same id on different machines', () => {
    const list = [ws('x', 'needs-feedback', 'm1'), ws('x', 'needs-feedback', 'm2')];
    expect(nextWorkspace(list, list[0]!)?.machineId).toBe('m2');
  });

  it('starts from the top when the active one is no longer listed', () => {
    const list = [ws('a', 'needs-feedback'), ws('b', 'needs-feedback')];
    expect(nextWorkspace(list, ws('gone', 'working'))?.id).toBe('a');
  });

  it('walks parents then their children, so a child that needs you follows its working parent', () => {
    const list = [
      { ...ws('c', 'needs-feedback'), parentId: 'p' },
      ws('n', 'needs-feedback'),
      ws('p', 'working'),
      ws('i', 'needs-feedback'),
    ];
    expect(nextWorkspace(list, list[2]!)?.id).toBe('c');
    expect(nextWorkspace(list, list[0]!)?.id).toBe('n');
  });

  it('skips a row folded under a waiting or done stage', () => {
    const review = { stage: { name: 'In review', kind: 'waiting' as const, since: 0 } };
    const done = { stage: { name: 'Done', kind: 'done' as const, since: 0 } };
    const list = [ws('a', 'needs-feedback'), { ...ws('r', 'finished'), ...review }, { ...ws('d', 'finished'), ...done }, ws('i', 'needs-feedback')];
    expect(nextWorkspace(list, list[0]!)?.id).toBe('i');
    expect(nextWorkspace(list, list[3]!)?.id).toBe('a');
    expect(nextWorkspace(list, list[1]!)?.id).toBe('a');
  });

  it('still visits a row under a waiting stage that asks, or a child that needs you under a blocked orchestrator', () => {
    const blocked = { stage: { name: 'Blocked', kind: 'waiting' as const, since: 0 } };
    const list = [
      ws('a', 'needs-feedback'),
      { ...ws('q', 'needs-feedback'), ...blocked },
      { ...ws('p', 'working'), ...blocked },
      { ...ws('h', 'needs-feedback'), parentId: 'p' },
      { ...ws('w', 'needs-feedback'), ...blocked, waiting: true as const },
    ];
    expect(nextWorkspace(list, list[0]!)?.id).toBe('q');
    expect(nextWorkspace(list, list[1]!)?.id).toBe('h');
    expect(nextWorkspace(list, list[3]!)?.id).toBe('a');
  });

  it('starts from a row that needs you, not a done one, though the done section is listed first', () => {
    const done = { stage: { name: 'Done', kind: 'done' as const, since: 0 } };
    const list = [{ ...ws('d', 'needs-feedback'), ...done }, ws('n', 'needs-feedback')];
    const gone = ws('closed', 'needs-feedback');
    expect(nextWorkspace(list, gone)?.id).toBe('n');
    expect(nextWorkspace(list, gone, (w) => w.projectPath)?.id).toBe('n');
  });

  it('visits a row under a waiting or done stage when stages are off', () => {
    const done = { stage: { name: 'Done', kind: 'done' as const, since: 0 } };
    const list = [ws('a', 'needs-feedback'), { ...ws('d', 'finished'), ...done }, ws('i', 'needs-feedback')];
    expect(nextWorkspace(list, list[0]!, null, false)?.id).toBe('d');
  });

  it('skips a child waiting on its orchestrator, which stays working', () => {
    const list = [ws('p', 'needs-feedback'), { ...ws('c', 'working'), parentId: 'p', waitingOn: 'parent' as const }];
    expect(nextWorkspace(list, list[0]!)).toBeNull();
  });
});

describe('nextWorkspace, grouped by project', () => {
  it('finishes a project before moving to the next one', () => {
    const list = [
      { ...ws('a1', 'needs-feedback'), projectPath: 'a' },
      { ...ws('b1', 'needs-feedback'), projectPath: 'b' },
      { ...ws('a2', 'needs-feedback'), projectPath: 'a' },
    ];
    expect(nextWorkspace(list, list[0]!, (w) => w.projectPath)?.id).toBe('a2');
    expect(nextWorkspace(list, list[0]!)?.id).toBe('b1');
  });
});
