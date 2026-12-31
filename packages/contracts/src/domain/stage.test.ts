import { describe, expect, it } from 'vitest';
import { DEFAULT_STAGES, defaultStage, findStage } from './stage';

describe('findStage', () => {
  it('matches case-insensitively and trimmed, returning the list spelling', () => {
    expect(findStage(DEFAULT_STAGES, ' to DO ')?.name).toBe('To do');
    expect(findStage(DEFAULT_STAGES, 'nope')).toBeUndefined();
  });
});

describe('DEFAULT_STAGES', () => {
  it('is To do, In progress, Blocked, Always on and Done', () => {
    expect(DEFAULT_STAGES).toEqual([
      { name: 'To do', kind: 'active' },
      { name: 'In progress', kind: 'active' },
      { name: 'Blocked', kind: 'waiting' },
      { name: 'Always on', kind: 'waiting' },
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
