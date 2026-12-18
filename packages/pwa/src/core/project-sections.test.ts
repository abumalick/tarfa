import { describe, it, expect } from 'vitest';
import type { Workspace, WorkspaceStatus } from '@tarfa/contracts';
import { doneBuckets, homeSections, listOrder, projectSections } from './project-sections';

const ws = (id: string, status: WorkspaceStatus, projectPath: string, extra: Partial<Workspace> = {}): Workspace => ({
  id,
  name: id,
  machineId: 'm',
  projectPath,
  command: 'bash',
  createdAt: 0,
  lastActivityAt: 0,
  status,
  ...extra,
});

const labelOf = (w: Workspace) => w.projectPath;

describe('listOrder', () => {
  const done = { stage: { name: 'Done', kind: 'done' as const, since: 1 } };
  const list = [
    ws('a1', 'needs-feedback', 'a'),
    ws('b1', 'needs-feedback', 'b', done),
    ws('a2', 'working', 'a'),
    ws('b2', 'working', 'b'),
    ws('p', 'parked', 'a'),
  ];

  it('reads the stage buckets in order, done last, then parked, when not grouped', () => {
    expect(listOrder(list, null).map((w) => w.id)).toEqual(['a1', 'a2', 'b2', 'b1', 'p']);
  });

  it('walks each parent then its children', () => {
    const nested = [ws('c', 'needs-feedback', 'a', { parentId: 'q' }), ws('q', 'working', 'a'), ws('i', 'needs-feedback', 'a')];
    expect(listOrder(nested, null).map((w) => w.id)).toEqual(['q', 'c', 'i']);
  });

  it('reads project by project with their stage buckets, then the done rows, then parked, when grouped', () => {
    const more = [ws('c1', 'needs-feedback', 'c', done), ...list];
    expect(listOrder(more, labelOf).map((w) => w.id)).toEqual(['a1', 'a2', 'b2', 'c1', 'b1', 'p']);
  });
});

describe('homeSections', () => {
  const stages = [
    { name: 'In review', kind: 'waiting' as const },
    { name: 'Done', kind: 'done' as const },
  ];
  const staged = (name: string, kind: 'waiting' | 'done') => ({ stage: { name, kind, since: 1 }, stages });

  it('splits each project into its stage buckets, a row needing you included, done left out', () => {
    const list = [
      ws('a1', 'needs-feedback', 'a'),
      ws('b1', 'needs-feedback', 'b', staged('In review', 'waiting')),
      ws('a2', 'working', 'a'),
      ws('a3', 'needs-feedback', 'a', staged('Done', 'done')),
      ws('b2', 'working', 'b', staged('In review', 'waiting')),
    ];
    expect(
      homeSections(list, labelOf).map((s) => [s.label, s.buckets.map((b) => [b.name, b.groups.map((g) => g.workspace.id)])]),
    ).toEqual([
      ['a', [['', ['a1', 'a2']]]],
      ['b', [['In review', ['b1', 'b2']]]],
    ]);
  });

  const shapeOf = (list: Workspace[]) =>
    homeSections(list, labelOf).map((s) => [
      s.label,
      s.buckets.flatMap((b) => b.groups).map((g) => [g.workspace.id, g.children.map((c) => c.id)]),
    ]);

  it('merges the same label on two machines into one section', () => {
    const list = [ws('a', 'needs-feedback', 'p', { machineId: 'm1' }), ws('b', 'needs-feedback', 'p', { machineId: 'm2' })];
    expect(shapeOf(list)).toEqual([['p', [['a', []], ['b', []]]]]);
  });

  it('keeps a child with its orchestrator even when it works in another folder', () => {
    const list = [ws('c', 'working', 'other', { parentId: 'p' }), ws('p', 'needs-feedback', 'main')];
    expect(shapeOf(list)).toEqual([['main', [['p', ['c']]]]]);
  });

  it('leaves parked workspaces out', () => {
    expect(shapeOf([ws('z', 'parked', 'p'), ws('y', 'needs-feedback', 'q')])).toEqual([['q', [['y', []]]]]);
  });

  it('places a section where its first group sits, whatever its stage', () => {
    const list = [
      ws('f1', 'needs-feedback', 'review-only', staged('In review', 'waiting')),
      ws('x1', 'working', 'active'),
      ws('f2', 'needs-feedback', 'review-only', staged('In review', 'waiting')),
    ];
    expect(homeSections(list, labelOf).map((s) => s.label)).toEqual(['review-only', 'active']);
  });

  it('leaves out a project whose rows are all done', () => {
    const list = [ws('f1', 'needs-feedback', 'done-only', staged('Done', 'done')), ws('x1', 'working', 'active')];
    expect(homeSections(list, labelOf).map((s) => s.label)).toEqual(['active']);
  });

  it('orders stage buckets by each project own stage list', () => {
    const order = (names: string[]) => names.map((name) => ({ name, kind: 'waiting' as const }));
    const inP = (id: string, project: string, name: string, names: string[]) =>
      ws(id, 'needs-feedback', project, { stage: { name, kind: 'waiting', since: 1 }, stages: order(names) });
    const list = [
      inP('a1', 'a', 'Beta', ['Alpha', 'Beta']),
      inP('a2', 'a', 'Alpha', ['Alpha', 'Beta']),
      inP('b1', 'b', 'Alpha', ['Beta', 'Alpha']),
      inP('b2', 'b', 'Beta', ['Beta', 'Alpha']),
    ];
    const names = homeSections(list, labelOf).map((s) => s.buckets.map((b) => b.name));
    expect(names).toEqual([['Alpha', 'Beta'], ['Beta', 'Alpha']]);
  });
});

describe('doneBuckets', () => {
  const stages = [{ name: 'Done', kind: 'done' as const }];
  const done = { stage: { name: 'Done', kind: 'done' as const, since: 1 }, stages };

  it('gathers the done rows of every project, threads kept whole, in list order', () => {
    const list = [
      ws('b1', 'needs-feedback', 'b', done),
      ws('a1', 'working', 'a'),
      ws('c', 'working', 'x', { parentId: 'a2' }),
      ws('a2', 'needs-feedback', 'a', done),
      ws('f', 'finished', 'c'),
      ws('p', 'parked', 'a', done),
    ];
    expect(doneBuckets(list).map((b) => [b.name, b.groups.map((g) => [g.workspace.id, g.children.map((c) => c.id)])])).toEqual([
      ['Done', [['b1', []], ['a2', ['c']]]],
      ['finished', [['f', []]]],
    ]);
  });

  it('is empty when nothing is done', () => {
    expect(doneBuckets([ws('a', 'needs-feedback', 'a')])).toEqual([]);
  });
});

const shape = (sections: ReturnType<typeof projectSections>) =>
  sections.map((s) => [s.label, s.groups.map((g) => [g.workspace.id, g.children.map((c) => c.id)])]);

describe('projectSections (stages off)', () => {
  it('places each project where its most urgent workspace sits, members in list order', () => {
    const list = [ws('a1', 'needs-feedback', 'a'), ws('b1', 'review', 'b'), ws('a2', 'working', 'a')];
    expect(shape(projectSections(list, labelOf))).toEqual([
      ['a', [['a1', []], ['a2', []]]],
      ['b', [['b1', []]]],
    ]);
  });

  it('gives a project of one workspace its own section', () => {
    expect(shape(projectSections([ws('x', 'needs-feedback', 'solo')], labelOf))).toEqual([['solo', [['x', []]]]]);
  });

  it('merges the same label on two machines into one section', () => {
    const list = [ws('a', 'needs-feedback', 'p', { machineId: 'm1' }), ws('b', 'needs-feedback', 'p', { machineId: 'm2' })];
    expect(shape(projectSections(list, labelOf))).toEqual([['p', [['a', []], ['b', []]]]]);
  });

  it('keeps a child with its orchestrator even when it works in another folder', () => {
    const list = [ws('c', 'needs-feedback', 'other', { parentId: 'p' }), ws('p', 'working', 'main')];
    expect(shape(projectSections(list, labelOf))).toEqual([['main', [['p', ['c']]]]]);
  });

  it('leaves parked workspaces out', () => {
    expect(shape(projectSections([ws('z', 'parked', 'p'), ws('y', 'needs-feedback', 'q')], labelOf))).toEqual([
      ['q', [['y', []]]],
    ]);
  });
});

describe('listOrder (stages off)', () => {
  const list = [ws('a1', 'needs-feedback', 'a'), ws('b1', 'review', 'b'), ws('a2', 'working', 'a')];

  it('is the nested order when not grouped', () => {
    expect(listOrder(list, null, false).map((w) => w.id)).toEqual(['a1', 'b1', 'a2']);
  });

  it('walks project by project when grouped', () => {
    expect(listOrder(list, labelOf, false).map((w) => w.id)).toEqual(['a1', 'a2', 'b1']);
  });

  it('ignores stages: nothing is lifted or moved below', () => {
    const done = { stage: { name: 'Done', kind: 'done' as const, since: 1 } };
    const staged = [ws('d', 'needs-feedback', 'a', done), ws('n', 'needs-feedback', 'b'), ws('w', 'working', 'a')];
    expect(listOrder(staged, null, false).map((w) => w.id)).toEqual(['d', 'n', 'w']);
  });
});
