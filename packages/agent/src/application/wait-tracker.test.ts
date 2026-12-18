import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Workspace } from '@tarfa/contracts';
import type { TmuxPort } from '../ports/tmux-port';
import { FileStatusStore } from '../infrastructure/file-status-store';
import { listWorkspaces } from './list-workspaces';
import { WAIT_HOLD_MS, WAIT_SETTLE_MS, WAIT_STARTING_MS, WaitTracker } from './wait-tracker';

const T0 = 1_800_000_000_000;

function ws(id: string, status: Workspace['status'], extra: Partial<Workspace> = {}): Workspace {
  return {
    machineId: 'm',
    id,
    name: id,
    projectPath: '/p',
    command: 'claude',
    createdAt: T0 - 3_600_000,
    lastActivityAt: T0,
    status,
    ...extra,
  };
}

describe('WaitTracker', () => {
  it('keeps waiting while the workspace works', () => {
    const t = new WaitTracker(['a'], T0);
    expect(t.observe([ws('a', 'working')], T0)).toEqual([]);
    expect(t.observe([ws('a', 'working')], T0 + 3_600_000)).toEqual([]);
  });

  // A close, a crash or a lost tmux server: nothing will ever change, so there is nothing to hold for.
  it('reports a workspace that is gone at once, even on the first look', () => {
    expect(new WaitTracker(['a'], T0).observe([], T0)).toEqual([{ id: 'a', state: 'gone' }]);
  });

  it('reports a parked workspace at once: it makes no progress on its own', () => {
    expect(new WaitTracker(['a'], T0).observe([ws('a', 'parked')], T0)).toEqual([{ id: 'a', state: 'parked' }]);
  });

  // The stop must last past the gap between a turn's Stop and a queued message's prompt.
  it('reports a stop seen after working once it has held', () => {
    const t = new WaitTracker(['a'], T0);
    t.observe([ws('a', 'working')], T0);
    expect(t.observe([ws('a', 'needs-feedback')], T0 + 2000)).toEqual([]);
    expect(t.observe([ws('a', 'needs-feedback')], T0 + 2000 + WAIT_HOLD_MS)).toEqual([{ id: 'a', state: 'needs-feedback' }]);
  });

  it('starts the hold over when the workspace goes back to work', () => {
    const t = new WaitTracker(['a'], T0);
    t.observe([ws('a', 'working')], T0);
    t.observe([ws('a', 'needs-feedback')], T0 + 2000);
    t.observe([ws('a', 'working')], T0 + 2000 + WAIT_HOLD_MS);
    expect(t.observe([ws('a', 'needs-feedback')], T0 + 2000 + 2 * WAIT_HOLD_MS)).toEqual([]);
  });

  // Right after a `tarfa send` the old state lingers until the recipient's turn starts.
  it('does not report a stop already there when it wakes up within the settle window', () => {
    const t = new WaitTracker(['a'], T0);
    const stopped = ws('a', 'working', { waitingOn: 'parent' });
    expect(t.observe([stopped], T0)).toEqual([]);
    expect(t.observe([stopped], T0 + WAIT_SETTLE_MS - 1)).toEqual([]);
    expect(t.observe([ws('a', 'working')], T0 + WAIT_SETTLE_MS)).toEqual([]);
  });

  // The orchestrator may start waiting after the child stopped: that stop must not be lost.
  it('reports a stop already there once the settle window has passed', () => {
    const t = new WaitTracker(['a'], T0);
    const stopped = ws('a', 'working', { waitingOn: 'parent' });
    t.observe([stopped], T0);
    expect(t.observe([stopped], T0 + WAIT_SETTLE_MS)).toEqual([{ id: 'a', state: 'needs-orchestrator' }]);
  });

  // No hook has fired yet, so a child still starting up reads needs-feedback
  // since its creation.
  it('treats a young workspace whose status nothing has set as still starting', () => {
    const t = new WaitTracker(['a'], T0);
    const young = ws('a', 'needs-feedback', { createdAt: T0 });
    expect(t.observe([young], T0)).toEqual([]);
    expect(t.observe([young], T0 + WAIT_SETTLE_MS)).toEqual([]);
    expect(t.observe([young], T0 + WAIT_STARTING_MS - 1)).toEqual([]);
  });

  // Claude's SessionStart stores its session id, which must not count as a status being set.
  it('still reads as starting through the real store once its session id is known', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tarfa-wait-'));
    try {
      const status = new FileStatusStore(join(dir, 'status.json'));
      status.setClaudeSessionId('a', 's1');
      const tmux = { listSessions: async () => [{ name: 'a', startPath: '/p', command: 'claude', createdAt: T0, title: '' }] } as unknown as TmuxPort;
      const listed = await listWorkspaces({ tmux, machineId: 'm', sessionPrefix: '', status });
      const t = new WaitTracker(['a'], T0);
      t.observe(listed, T0);
      expect(t.observe(listed, T0 + WAIT_SETTLE_MS)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // A hook set this one: a permission prompt in the child's first minute, not its startup.
  it('reports a young workspace that asks after the settle window', () => {
    const t = new WaitTracker(['a'], T0);
    const asking = ws('a', 'needs-feedback', { createdAt: T0 - 5000 });
    expect(t.observe([asking], T0)).toEqual([]);
    expect(t.observe([asking], T0 + WAIT_SETTLE_MS)).toEqual([{ id: 'a', state: 'needs-feedback' }]);
  });

  // One stuck before its first hook (a trust prompt, say) must not hang the wait for good.
  it('reports a workspace still unset once it is past its startup', () => {
    const t = new WaitTracker(['a'], T0);
    const young = ws('a', 'needs-feedback', { createdAt: T0 });
    expect(t.observe([young], T0 + WAIT_STARTING_MS - 1)).toEqual([]);
    expect(t.observe([young], T0 + WAIT_STARTING_MS)).toEqual([{ id: 'a', state: 'needs-feedback' }]);
  });

  // A child that messaged its parent and is still thinking reads the same until its next tool.
  it('gives needs-orchestrator the settle window even after working', () => {
    const t = new WaitTracker(['a'], T0);
    const messaged = ws('a', 'working', { waitingOn: 'parent' });
    t.observe([ws('a', 'working')], T0);
    expect(t.observe([messaged], T0 + 2000)).toEqual([]);
    expect(t.observe([messaged], T0 + 2000 + WAIT_SETTLE_MS - 1)).toEqual([]);
    expect(t.observe([messaged], T0 + 2000 + WAIT_SETTLE_MS)).toEqual([{ id: 'a', state: 'needs-orchestrator' }]);
  });

  // A turn that ended on a waiting stage stays `working` until its next prompt or tool call.
  it('reports a turn that ended on a waiting stage once the settle window has passed', () => {
    const t = new WaitTracker(['a'], T0);
    const staged = ws('a', 'working', { waiting: true });
    t.observe([ws('a', 'working')], T0);
    expect(t.observe([staged], T0 + 2000)).toEqual([]);
    expect(t.observe([staged], T0 + 2000 + WAIT_SETTLE_MS - 1)).toEqual([]);
    expect(t.observe([staged], T0 + 2000 + WAIT_SETTLE_MS)).toEqual([{ id: 'a', state: 'waiting' }]);
  });

  it('reports every named workspace that stopped, and only those', () => {
    const t = new WaitTracker(['a', 'b', 'c'], T0);
    const out = t.observe([ws('a', 'parked'), ws('b', 'working'), ws('other', 'parked')], T0);
    expect(out).toEqual([
      { id: 'a', state: 'parked' },
      { id: 'c', state: 'gone' },
    ]);
  });

  // A child whose tests run in the background resumes by itself: waking its orchestrator is noise.
  it('keeps waiting through a turn that ended on pending work', () => {
    const t = new WaitTracker(['a'], T0);
    const held = ws('a', 'working', { turnEnded: true });
    expect(t.observe([held], T0)).toEqual([]);
    expect(t.observe([held], T0 + 3_600_000)).toEqual([]);
  });
});
