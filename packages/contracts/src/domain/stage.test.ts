import { describe, expect, it } from 'vitest';
import { DEFAULT_STAGES, defaultStage, findStage, parseStages } from './stage';

describe('parseStages', () => {
  it('defaults the kind to active', () => {
    expect(parseStages({ stages: [{ name: 'In review', kind: 'waiting' }, { name: 'Doing' }] })).toEqual([
      { name: 'In review', kind: 'waiting' },
      { name: 'Doing', kind: 'active' },
    ]);
  });

  it('trims names', () => {
    expect(parseStages({ stages: [{ name: ' Doing ' }] })).toEqual([{ name: 'Doing', kind: 'active' }]);
  });

  it.each([
    ['no stages', {}],
    ['not an object', 'x'],
    ['empty list', { stages: [] }],
    ['duplicate names, case-insensitively', { stages: [{ name: 'a' }, { name: 'A' }] }],
    ['an unknown kind', { stages: [{ name: 'a', kind: 'nope' }] }],
    ['an empty name', { stages: [{ name: '  ' }] }],
    ['a name over 40 characters', { stages: [{ name: 'x'.repeat(41) }] }],
  ])('returns null for %s', (_label, raw) => {
    expect(parseStages(raw)).toBeNull();
  });
});

describe('findStage', () => {
  it('matches case-insensitively and trimmed, returning the list spelling', () => {
    expect(findStage(DEFAULT_STAGES, ' to DO ')?.name).toBe('To do');
    expect(findStage(DEFAULT_STAGES, 'nope')).toBeUndefined();
  });
});

describe('DEFAULT_STAGES', () => {
  it('is the Kanban columns plus Blocked', () => {
    expect(DEFAULT_STAGES).toEqual([
      { name: 'To do', kind: 'active' },
      { name: 'In progress', kind: 'active' },
      { name: 'Review', kind: 'waiting' },
      { name: 'Blocked', kind: 'waiting' },
      { name: 'Done', kind: 'done' },
    ]);
  });
});

describe('defaultStage', () => {
  it('is In progress, matched case-insensitively', () => {
    expect(defaultStage(DEFAULT_STAGES)).toEqual({ name: 'In progress', kind: 'active' });
    expect(defaultStage([{ name: 'Todo', kind: 'active' }, { name: 'in Progress', kind: 'active' }])?.name).toBe('in Progress');
  });
  it('falls back to the first active stage, and is none without one', () => {
    expect(defaultStage([{ name: 'Review', kind: 'waiting' }, { name: 'Doing', kind: 'active' }])?.name).toBe('Doing');
    expect(defaultStage([{ name: 'In progress', kind: 'waiting' }, { name: 'Doing', kind: 'active' }])?.name).toBe('Doing');
    expect(defaultStage([{ name: 'Review', kind: 'waiting' }, { name: 'Done', kind: 'done' }])).toBeUndefined();
    expect(defaultStage([])).toBeUndefined();
  });
});
