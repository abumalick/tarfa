import { describe, it, expect } from 'vitest';
import { expireHeldTurns, HOLD_LIMIT_MS } from './expire-held-turns';
import { applyHookEvent } from './apply-hook-event';
import { InMemoryStatusStore } from '../infrastructure/in-memory-status-store';
import type { HookEventEntry } from '../ports/hook-event-log-port';

function setup() {
  let now = 1_000_000;
  const store = new InMemoryStatusStore(() => now);
  const entries: HookEventEntry[] = [];
  const deps = {
    store,
    deferred: new Set<string>(),
    dismissed: new Set<string>(),
    turnEnded: {
      has: (id: string) => store.getTurnEnded(id),
      add: (id: string) => store.setTurnEnded(id, true),
      delete: (id: string) => store.setTurnEnded(id, false),
    },
    messagedLast: new Set<string>(),
    sentDuringTool: new Set<string>(),
    stagedLast: new Set<string>(),
    stagedDuringTool: new Set<string>(),
    questionPending: new Set<string>(),
    log: { append: async (e: HookEventEntry) => void entries.push(e) },
  };
  const hook = (event: string, claude: unknown = {}) =>
    applyHookEvent(deps, { sessionName: 'w1', event, claude });
  const heldOnShell = () => {
    hook('UserPromptSubmit');
    hook('Stop', {
      background_tasks: [{ id: 't1', type: 'shell', status: 'running', description: 'run the tests' }],
      last_assistant_message: 'The tests are running; I will report when they finish.',
    });
  };
  return {
    deps,
    store,
    entries,
    hook,
    heldOnShell,
    advance: (ms: number) => (now += ms),
    expire: () => expireHeldTurns(deps, now),
  };
}

describe('expireHeldTurns', () => {
  it('moves a turn held on background work to needs-feedback once the limit has passed', () => {
    const t = setup();
    t.heldOnShell();
    expect(t.store.get('w1')).toBe('working');
    expect(t.store.getTurnEnded('w1')).toBe(true);

    t.advance(HOLD_LIMIT_MS - 1);
    expect(t.expire()).toEqual([]);
    expect(t.store.get('w1')).toBe('working');

    t.advance(1);
    expect(t.expire()).toEqual(['w1']);
    expect(t.store.get('w1')).toBe('needs-feedback');
    expect(t.store.getTurnEnded('w1')).toBe(false);
    expect(t.deps.deferred.has('w1')).toBe(false);
    expect(t.entries.at(-1)).toMatchObject({
      workspace: 'w1',
      event: 'HoldExpired',
      reason: 'hold-expired',
      before: { status: 'working', turnEnded: true, deferred: true },
      after: { status: 'needs-feedback', turnEnded: false, deferred: false },
    });
  });

  it('counts from the end of the turn, so a new held turn starts the limit over', () => {
    const t = setup();
    t.heldOnShell();
    t.advance(HOLD_LIMIT_MS - 1);
    // The task finished and the session resumed on its own, then held again.
    t.heldOnShell();
    t.advance(HOLD_LIMIT_MS - 1);
    expect(t.expire()).toEqual([]);
    expect(t.store.get('w1')).toBe('working');
  });

  it('starts the limit over at each held turn end, even with no prompt or tool between them', () => {
    const t = setup();
    t.heldOnShell();
    t.advance(HOLD_LIMIT_MS - 5 * 60_000);
    // One task finished and woke the session, which replied without a tool and held again.
    t.hook('Stop', {
      background_tasks: [{ id: 't2', type: 'shell', status: 'running', description: 'second task' }],
      last_assistant_message: 'The first task is done; the second still runs.',
    });
    t.advance(HOLD_LIMIT_MS - 1);
    expect(t.expire()).toEqual([]);
    expect(t.store.get('w1')).toBe('working');
  });

  it('then lets the session resume as usual when the background work wakes it', () => {
    const t = setup();
    t.heldOnShell();
    t.advance(HOLD_LIMIT_MS);
    t.expire();
    t.hook('UserPromptSubmit');
    expect(t.store.get('w1')).toBe('working');
    expect(t.store.getTurnEnded('w1')).toBe(false);
  });

  it('leaves a turn that ended on a message to another session: that session owes the reply', () => {
    const t = setup();
    t.hook('UserPromptSubmit');
    t.deps.messagedLast.add('w1');
    t.hook('Stop', { last_assistant_message: 'Asked the orchestrator.' });
    expect(t.store.getTurnEnded('w1')).toBe(true);
    t.advance(HOLD_LIMIT_MS * 4);
    expect(t.expire()).toEqual([]);
    expect(t.store.get('w1')).toBe('working');
  });

  it('leaves a turn held on a waiting stage, even one that started its background work after setting it', () => {
    const t = setup();
    t.hook('UserPromptSubmit');
    t.store.setStage('w1', { name: 'Blocked', kind: 'waiting' });
    // The tool call that starts the background work comes after the stage was set.
    t.hook('PreToolUse', { tool_name: 'Bash' });
    t.hook('PostToolUse', { tool_name: 'Bash' });
    t.hook('Stop', { background_tasks: [{ id: 't1', type: 'shell', status: 'running' }], last_assistant_message: 'Waiting on CI.' });
    expect(t.store.getTurnEnded('w1')).toBe(true);
    t.advance(HOLD_LIMIT_MS * 4);
    expect(t.expire()).toEqual([]);
    expect(t.store.get('w1')).toBe('working');
  });

  it('does nothing to a session whose turn is not over, nor to one that already needs the user', () => {
    const t = setup();
    t.hook('UserPromptSubmit');
    t.store.set('w2', 'needs-feedback');
    t.advance(HOLD_LIMIT_MS * 4);
    expect(t.expire()).toEqual([]);
    expect(t.store.get('w1')).toBe('working');
    expect(t.store.get('w2')).toBe('needs-feedback');
  });
});
