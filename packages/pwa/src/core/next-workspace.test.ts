import { describe, it, expect } from 'vitest';
import { DEFAULT_STAGES, type Workspace, type WorkspaceStatus } from '@tarfa/contracts';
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

  it('visits only the rows on the default stage, even when another stage\'s row needs you', () => {
    const on = (name: string, kind: 'active' | 'waiting' | 'done') => ({ stage: { name, kind, since: 0 }, stages: [...DEFAULT_STAGES] });
    const list = [
      { ...ws('t', 'needs-feedback'), ...on('To do', 'active') },
      { ...ws('r', 'needs-feedback'), ...on('Review', 'waiting') },
      { ...ws('b', 'needs-feedback'), ...on('Blocked', 'waiting') },
      { ...ws('d', 'needs-feedback'), ...on('Done', 'done') },
      { ...ws('p1', 'needs-feedback'), ...on('In progress', 'active') },
      { ...ws('p2', 'needs-feedback'), ...on('In progress', 'active') },
    ];
    const from = (id: string) => nextWorkspace(list, list.find((w) => w.id === id)!)?.id;
    expect(from('p1')).toBe('p2');
    expect(from('p2')).toBe('p1');
    expect(from('t')).toBe('p1');
    expect(nextWorkspace(list.slice(0, 5), list[4]!)).toBeNull();
    expect(nextWorkspace(list, list[4]!, (w) => w.projectPath)?.id).toBe('p2');
  });

  it('skips a legacy review row, and visits an In progress row that came without the stage list', () => {
    const list = [
      ws('a', 'needs-feedback'),
      ws('legacy', 'review'),
      { ...ws('p', 'needs-feedback'), stage: { name: 'In progress', kind: 'active' as const, since: 0 } },
    ];
    expect(nextWorkspace(list, list[0]!)?.id).toBe('p');
    expect(nextWorkspace(list, list[2]!)?.id).toBe('a');
  });

  it('goes by a child\'s own stage, not its orchestrator\'s', () => {
    const on = (name: string, kind: 'active' | 'waiting') => ({ stage: { name, kind, since: 0 }, stages: [...DEFAULT_STAGES] });
    const list = [
      { ...ws('a', 'needs-feedback'), ...on('In progress', 'active') },
      { ...ws('todo', 'needs-feedback'), ...on('To do', 'active'), parentId: 'a' },
      { ...ws('p', 'needs-feedback'), ...on('Blocked', 'waiting') },
      { ...ws('c', 'needs-feedback'), ...on('In progress', 'active'), parentId: 'p' },
    ];
    expect(nextWorkspace(list, list[0]!)?.id).toBe('c');
    expect(nextWorkspace(list, list[3]!)?.id).toBe('a');
  });

  it('starts from the in-progress row, not a done one, when the active one is no longer listed', () => {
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
