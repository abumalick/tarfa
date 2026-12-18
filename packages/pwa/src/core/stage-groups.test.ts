import { describe, it, expect } from 'vitest';
import type { Workspace, WorkspaceStatus } from '@tarfa/contracts';
import { closable, effectiveStage, homeGroups, outOfTheWay, resumeStage } from './stage-groups';

const stages = [
  { name: 'To do', kind: 'active' as const },
  { name: 'In progress', kind: 'active' as const },
  { name: 'In review', kind: 'waiting' as const },
  { name: 'Blocked', kind: 'waiting' as const },
  { name: 'Done', kind: 'done' as const },
];
const ws = (id: string, status: WorkspaceStatus, extra: Partial<Workspace> = {}): Workspace => ({
  id,
  name: id,
  machineId: 'm',
  projectPath: 'p',
  command: 'bash',
  createdAt: 0,
  lastActivityAt: 7,
  status,
  ...extra,
});
const stage = (name: string, kind: 'active' | 'waiting' | 'done') => ({ name, kind, since: 1 });
const ids = (gs: { workspace: Workspace }[]) => gs.map((g) => g.workspace.id);
const buckets = (h: ReturnType<typeof homeGroups>) => h.map((b) => [b.name, ids(b.groups)]);

describe('effectiveStage', () => {
  it('prefers the workspace stage', () => {
    expect(effectiveStage(ws('a', 'review', { stage: stage('Done', 'done') }))?.name).toBe('Done');
  });
  it('maps legacy statuses', () => {
    expect(effectiveStage(ws('a', 'review'))).toEqual({ name: 'review', kind: 'waiting', since: 7, legacy: 'review' });
    expect(effectiveStage(ws('a', 'blocked'))?.kind).toBe('waiting');
    expect(effectiveStage(ws('a', 'finished'))).toMatchObject({ kind: 'done', legacy: 'finished' });
  });
  it('is undefined otherwise', () => {
    expect(effectiveStage(ws('a', 'working'))).toBeUndefined();
  });
});

describe('homeGroups', () => {
  it('files a needs-feedback row under its stage, with no needs-you bucket', () => {
    const h = homeGroups([ws('a', 'needs-feedback', { stage: stage('In review', 'waiting'), stages })]);
    expect(h).toEqual([{ name: 'In review', kind: 'waiting', groups: [{ workspace: expect.objectContaining({ id: 'a' }), children: [] }] }]);
  });

  it('files a whole thread under its orchestrator stage, a child needing you included', () => {
    const h = homeGroups([
      ws('c', 'needs-feedback', { parentId: 'p', stage: stage('In progress', 'active'), stages }),
      ws('p', 'working', { stage: stage('Blocked', 'waiting'), stages }),
    ]);
    expect(h.map((b) => [b.name, b.groups.map((g) => [g.workspace.id, g.children.map((c) => c.id)])])).toEqual([
      ['Blocked', [['p', ['c']]]],
    ]);
    expect(outOfTheWay(h).map((w) => w.id)).toEqual(['p']);
  });

  it('files a legacy status by its name and mapped kind', () => {
    const h = homeGroups([ws('a', 'review'), ws('b', 'finished')]);
    expect(h.map((b) => [b.name, b.kind])).toEqual([['finished', 'done'], ['review', 'waiting']]);
  });

  it('puts the rows with no stage in one unnamed bucket', () => {
    const h = homeGroups([ws('a', 'working'), ws('b', 'needs-feedback')]);
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ name: '', kind: 'none' });
    expect(ids(h[0]!.groups)).toEqual(['a', 'b']);
  });

  it('orders done first, then active stages furthest along first, then no stage, then waiting by list index', () => {
    const h = homeGroups([
      ws('d', 'needs-feedback', { stage: stage('Done', 'done'), stages }),
      ws('b', 'needs-feedback', { stage: stage('Blocked', 'waiting'), stages }),
      ws('n', 'needs-feedback'),
      ws('t', 'needs-feedback', { stage: stage('To do', 'active'), stages }),
      ws('r', 'needs-feedback', { stage: stage('In review', 'waiting'), stages }),
      ws('i', 'needs-feedback', { stage: stage('In progress', 'active'), stages }),
      ws('l1', 'review'),
    ]);
    expect(buckets(h)).toEqual([
      ['Done', ['d']],
      ['In progress', ['i']],
      ['To do', ['t']],
      ['', ['n']],
      ['In review', ['r']],
      ['Blocked', ['b']],
      ['review', ['l1']],
    ]);
  });

  it('puts an active stage missing from the list after the listed ones', () => {
    const h = homeGroups([
      ws('x', 'needs-feedback', { stage: stage('Old', 'active'), stages }),
      ws('t', 'needs-feedback', { stage: stage('To do', 'active'), stages }),
    ]);
    expect(buckets(h)).toEqual([['To do', ['t']], ['Old', ['x']]]);
  });

  it('keeps list order within a bucket and excludes parked', () => {
    const r = (id: string) => ws(id, 'needs-feedback', { stage: stage('In review', 'waiting'), stages });
    const h = homeGroups([r('x'), ws('pk', 'parked'), r('y'), r('z')]);
    expect(buckets(h)).toEqual([['In review', ['x', 'y', 'z']]]);
  });
});

describe('closable', () => {
  it('is true for a row on a done stage, whatever its activity', () => {
    expect(closable(ws('a', 'needs-feedback', { stage: stage('Done', 'done'), stages }))).toBe(true);
    expect(closable(ws('a', 'working', { stage: stage('Done', 'done'), stages }))).toBe(true);
    expect(closable(ws('a', 'finished'))).toBe(true);
  });
  it('is false for any other stage or none', () => {
    expect(closable(ws('a', 'needs-feedback', { stage: stage('In progress', 'active'), stages }))).toBe(false);
    expect(closable(ws('a', 'needs-feedback', { stage: stage('Blocked', 'waiting'), stages }))).toBe(false);
    expect(closable(ws('a', 'review'))).toBe(false);
    expect(closable(ws('a', 'needs-feedback'))).toBe(false);
  });
});

describe('resumeStage', () => {
  it('names the stage a To do, review or blocked row goes back to', () => {
    expect(resumeStage(ws('a', 'needs-feedback', { stage: stage('To do', 'active'), stages }))).toBe('In progress');
    expect(resumeStage(ws('a', 'needs-feedback', { stage: stage('In review', 'waiting'), stages }))).toBe('In progress');
    expect(resumeStage(ws('a', 'needs-feedback', { stage: stage('Blocked', 'waiting'), stages }))).toBe('In progress');
  });
  it('falls back to the first active stage when the list has no In progress', () => {
    const custom = [
      { name: 'Doing', kind: 'active' as const },
      { name: 'Waiting', kind: 'waiting' as const },
    ];
    expect(resumeStage(ws('a', 'needs-feedback', { stage: stage('Waiting', 'waiting'), stages: custom }))).toBe('Doing');
  });
  it('is undefined for a row already in progress, done, with no stage, or with no active stage to go to', () => {
    expect(resumeStage(ws('a', 'working', { stage: stage('In progress', 'active'), stages }))).toBeUndefined();
    expect(resumeStage(ws('a', 'needs-feedback', { stage: stage('Done', 'done'), stages }))).toBeUndefined();
    expect(resumeStage(ws('a', 'review'))).toBeUndefined();
    expect(resumeStage(ws('a', 'needs-feedback'))).toBeUndefined();
    expect(resumeStage(ws('a', 'needs-feedback', { stage: stage('Blocked', 'waiting'), stages: [] }))).toBeUndefined();
  });
});
