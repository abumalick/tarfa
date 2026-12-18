import { describe, expect, it } from 'vitest';
import { DEFAULT_STAGES, type Workspace } from '@tarfa/contracts';
import { nextForUser } from './next-for-user';

const ws = (id: string, lastActivityAt: number, o: Partial<Workspace> = {}): Workspace => ({
  machineId: 'm', id, name: id, projectPath: '/w', command: 'claude', createdAt: 0, lastActivityAt,
  status: 'needs-feedback', stages: [...DEFAULT_STAGES], stage: { name: 'In progress', kind: 'active', since: 0 }, ...o,
});
const on = (name: string, kind: 'active' | 'waiting' | 'done') => ({ stage: { name, kind, since: 0 } });

describe('nextForUser', () => {
  it('names the one that has needed the user longest, and how many are left', () => {
    const { next, left } = nextForUser([ws('new', 30), ws('old', 10), ws('busy', 1, { status: 'working' }), ws('gone', 2, { status: 'parked' })], {});
    expect([next?.id, left]).toEqual(['old', 1]);
  });

  it('puts a pinned workspace first', () => {
    expect(nextForUser([ws('old', 10), ws('pinned', 30, { urgent: true })], {}).next?.id).toBe('pinned');
  });

  it('keeps to the default stage unless all are asked for', () => {
    const list = [ws('todo', 1, on('To do', 'active')), ws('blocked', 2, on('Blocked', 'waiting')), ws('now', 9)];
    expect(nextForUser(list, {}).next?.id).toBe('now');
    expect(nextForUser(list, { all: true }).next?.id).toBe('todo');
  });

  it('takes a workspace with no stage', () => {
    const { stage: _stage, stages: _stages, ...bare } = ws('bare', 1);
    expect(nextForUser([bare], {}).next?.id).toBe('bare');
  });

  it('leaves out the caller and the skipped ones', () => {
    const list = [ws('lead', 1), ws('later', 2), ws('b', 3)];
    expect(nextForUser(list, { caller: 'lead', skip: ['later'] })).toMatchObject({ next: { id: 'b' }, left: 0 });
    expect(nextForUser(list, { caller: 'lead', skip: ['later', 'b'] })).toEqual({ next: null, left: 0 });
  });
});
