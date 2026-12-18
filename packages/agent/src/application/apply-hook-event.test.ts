import { describe, it, expect } from 'vitest';
import { applyHookEvent, markSent, markStaged } from './apply-hook-event';
import type { WorkspaceStatus } from '@tarfa/contracts';
import type { StatusStorePort } from '../ports/status-store-port';
import type { HookEventEntry } from '../ports/hook-event-log-port';

function fakeStore(initial: Record<string, WorkspaceStatus> = {}) {
  const sets: Array<[string, string]> = [];
  const sessionIds: Array<[string, string]> = [];
  const current = new Map(Object.entries(initial));
  const store: Pick<StatusStorePort, 'get' | 'set' | 'setClaudeSessionId'> = {
    get: (id) => current.get(id),
    set: (id, s) => {
      sets.push([id, s]);
      current.set(id, s);
    },
    setClaudeSessionId: (id, sessionId) => sessionIds.push([id, sessionId]),
  };
  return { store, sets, sessionIds };
}

const runningTask = { background_tasks: [{ id: 'b00000001', type: 'shell', status: 'running' }] };
const idlePrompt = { notification_type: 'idle_prompt', message: 'Claude is waiting for your input' };

describe('applyHookEvent', () => {
  it('sets status for a known event and returns the change', () => {
    const f = fakeStore();
    const result = applyHookEvent(
      { store: f.store, deferred: new Set(), messagedLast: new Set(), sentDuringTool: new Set<string>(), stagedLast: new Set<string>(), stagedDuringTool: new Set<string>(), questionPending: new Set<string>() },
      { sessionName: 'perch-aa', event: 'Notification' },
    );
    expect(result).toEqual({ workspaceId: 'perch-aa', status: 'needs-feedback' });
    expect(f.sets).toEqual([['perch-aa', 'needs-feedback']]);
  });

  it('ignores an unknown event and writes nothing', () => {
    const f = fakeStore();
    const result = applyHookEvent(
      { store: f.store, deferred: new Set(), messagedLast: new Set(), sentDuringTool: new Set<string>(), stagedLast: new Set<string>(), stagedDuringTool: new Set<string>(), questionPending: new Set<string>() },
      { sessionName: 'perch-aa', event: 'Whatever' },
    );
    expect(result).toBeNull();
    expect(f.sets).toEqual([]);
  });

  it('writes nothing and marks the session deferred when a background task is running', () => {
    const f = fakeStore();
    const deferred = new Set<string>();
    const result = applyHookEvent(
      { store: f.store, deferred, messagedLast: new Set(), sentDuringTool: new Set<string>(), stagedLast: new Set<string>(), stagedDuringTool: new Set<string>(), questionPending: new Set<string>() },
      { sessionName: 'perch-aa', event: 'Stop', claude: runningTask },
    );
    expect(result).toBeNull();
    expect(f.sets).toEqual([]);
    expect(deferred.has('perch-aa')).toBe(true);
  });

  it('swallows the idle prompt of a deferred session', () => {
    const f = fakeStore();
    const deferred = new Set(['perch-aa']);
    const result = applyHookEvent(
      { store: f.store, deferred, messagedLast: new Set(), sentDuringTool: new Set<string>(), stagedLast: new Set<string>(), stagedDuringTool: new Set<string>(), questionPending: new Set<string>() },
      { sessionName: 'perch-aa', event: 'Notification', claude: idlePrompt },
    );
    expect(result).toBeNull();
    expect(f.sets).toEqual([]);
    expect(deferred.has('perch-aa')).toBe(true);
  });

  it('does not swallow the idle prompt of a different, undeferred session', () => {
    const f = fakeStore();
    const deferred = new Set(['perch-aa']);
    const result = applyHookEvent(
      { store: f.store, deferred, messagedLast: new Set(), sentDuringTool: new Set<string>(), stagedLast: new Set<string>(), stagedDuringTool: new Set<string>(), questionPending: new Set<string>() },
      { sessionName: 'perch-bb', event: 'Notification', claude: idlePrompt },
    );
    expect(result).toEqual({ workspaceId: 'perch-bb', status: 'needs-feedback' });
    expect(deferred.has('perch-aa')).toBe(true);
  });

  it('clears the deferral once the background task is gone', () => {
    const f = fakeStore();
    const deferred = new Set(['perch-aa']);
    const result = applyHookEvent(
      { store: f.store, deferred, messagedLast: new Set(), sentDuringTool: new Set<string>(), stagedLast: new Set<string>(), stagedDuringTool: new Set<string>(), questionPending: new Set<string>() },
      { sessionName: 'perch-aa', event: 'Stop', claude: { background_tasks: [] } },
    );
    expect(result).toEqual({ workspaceId: 'perch-aa', status: 'needs-feedback' });
    expect(deferred.has('perch-aa')).toBe(false);
  });

  it("keeps the deferral through a background subagent's own tool calls", () => {
    const f = fakeStore();
    const deferred = new Set(['perch-aa']);
    applyHookEvent({ store: f.store, deferred, messagedLast: new Set(), sentDuringTool: new Set<string>(), stagedLast: new Set<string>(), stagedDuringTool: new Set<string>(), questionPending: new Set<string>() }, { sessionName: 'perch-aa', event: 'PreToolUse' });
    expect(deferred.has('perch-aa')).toBe(true);
    expect(f.sets).toEqual([['perch-aa', 'working']]);
  });

  it('captures a valid session_id from the hook payload', () => {
    const f = fakeStore();
    applyHookEvent(
      { store: f.store, deferred: new Set(), messagedLast: new Set(), sentDuringTool: new Set<string>(), stagedLast: new Set<string>(), stagedDuringTool: new Set<string>(), questionPending: new Set<string>() },
      { sessionName: 'perch-aa', event: 'UserPromptSubmit', claude: { session_id: 'abc-123' } },
    );
    expect(f.sessionIds).toEqual([['perch-aa', 'abc-123']]);
  });

  it('does not capture a session id from a payload missing it', () => {
    const f = fakeStore();
    applyHookEvent(
      { store: f.store, deferred: new Set(), messagedLast: new Set(), sentDuringTool: new Set<string>(), stagedLast: new Set<string>(), stagedDuringTool: new Set<string>(), questionPending: new Set<string>() },
      { sessionName: 'perch-aa', event: 'UserPromptSubmit', claude: { cwd: '/x' } },
    );
    expect(f.sessionIds).toEqual([]);
  });

  it('does not capture a session id from a malformed payload (wrong type, or no claude object)', () => {
    const f = fakeStore();
    applyHookEvent(
      { store: f.store, deferred: new Set(), messagedLast: new Set(), sentDuringTool: new Set<string>(), stagedLast: new Set<string>(), stagedDuringTool: new Set<string>(), questionPending: new Set<string>() },
      { sessionName: 'perch-aa', event: 'UserPromptSubmit', claude: { session_id: 42 } },
    );
    applyHookEvent(
      { store: f.store, deferred: new Set(), messagedLast: new Set(), sentDuringTool: new Set<string>(), stagedLast: new Set<string>(), stagedDuringTool: new Set<string>(), questionPending: new Set<string>() },
      { sessionName: 'perch-aa', event: 'UserPromptSubmit' },
    );
    expect(f.sessionIds).toEqual([]);
  });

  it('keeps a session that ended its turn after SendMessage at working, through the idle prompt', () => {
    const f = fakeStore();
    const deps = { store: f.store, deferred: new Set<string>(), messagedLast: new Set<string>(), sentDuringTool: new Set<string>(), stagedLast: new Set<string>(), stagedDuringTool: new Set<string>(), questionPending: new Set<string>() };
    applyHookEvent(deps, { sessionName: 'perch-aa', event: 'PostToolUse', claude: { tool_name: 'SendMessage' } });
    expect(applyHookEvent(deps, { sessionName: 'perch-aa', event: 'Stop', claude: {} })).toBeNull();
    expect(applyHookEvent(deps, { sessionName: 'perch-aa', event: 'Notification', claude: idlePrompt })).toBeNull();
    expect(f.sets).toEqual([['perch-aa', 'working']]);
  });

  it('a reply then a normal turn end needs feedback again', () => {
    const f = fakeStore();
    const deps = { store: f.store, deferred: new Set<string>(), messagedLast: new Set<string>(), sentDuringTool: new Set<string>(), stagedLast: new Set<string>(), stagedDuringTool: new Set<string>(), questionPending: new Set<string>() };
    applyHookEvent(deps, { sessionName: 'perch-aa', event: 'PostToolUse', claude: { tool_name: 'SendMessage' } });
    applyHookEvent(deps, { sessionName: 'perch-aa', event: 'Stop', claude: {} });
    applyHookEvent(deps, { sessionName: 'perch-aa', event: 'UserPromptSubmit' });
    expect(deps.messagedLast.has('perch-aa')).toBe(false);
    expect(applyHookEvent(deps, { sessionName: 'perch-aa', event: 'Stop', claude: {} })).toEqual({
      workspaceId: 'perch-aa',
      status: 'needs-feedback',
    });
  });

  // Codex sends a `session_id` too, but parking resumes with `claude --resume`, which a Codex
  // workspace cannot take: recording it would let a Codex workspace be parked and then reopened
  // without its conversation.
  it('does not capture a session id from a Codex hook', () => {
    const f = fakeStore();
    applyHookEvent(
      { store: f.store, deferred: new Set(), messagedLast: new Set(), sentDuringTool: new Set<string>(), stagedLast: new Set<string>(), stagedDuringTool: new Set<string>(), questionPending: new Set<string>() },
      { sessionName: 'perch-aa', event: 'UserPromptSubmit', agent: 'codex', claude: { session_id: 'codex-1' } },
    );
    expect(f.sessionIds).toEqual([]);
    expect(f.sets).toEqual([['perch-aa', 'working']]);
  });

  it('a resumed session ends a working the previous process left behind', () => {
    const f = fakeStore({ 'perch-aa': 'working' });
    const deps = { store: f.store, deferred: new Set(['perch-aa']), messagedLast: new Set<string>(), sentDuringTool: new Set<string>(), stagedLast: new Set<string>(), stagedDuringTool: new Set<string>(), questionPending: new Set<string>() };
    applyHookEvent(deps, { sessionName: 'perch-aa', event: 'SessionStart', claude: { source: 'resume' } });
    expect(f.sets).toEqual([['perch-aa', 'needs-feedback']]);
    expect(deps.deferred.has('perch-aa')).toBe(false);
  });

  it('an unparked session keeps the needs-feedback its unpark set', () => {
    const f = fakeStore({ 'perch-aa': 'needs-feedback' });
    applyHookEvent(
      { store: f.store, deferred: new Set(), messagedLast: new Set(), sentDuringTool: new Set<string>(), stagedLast: new Set<string>(), stagedDuringTool: new Set<string>(), questionPending: new Set<string>() },
      { sessionName: 'perch-aa', event: 'SessionStart', claude: { source: 'resume' } },
    );
    expect(f.sets).toEqual([]);
  });

  describe('hook-event log', () => {
    function logged(initial: Record<string, WorkspaceStatus> = {}) {
      const entries: HookEventEntry[] = [];
      const f = fakeStore(initial);
      const deps = {
        store: f.store,
        deferred: new Set<string>(),
        messagedLast: new Set<string>(),
        sentDuringTool: new Set<string>(),
        stagedLast: new Set<string>(),
        stagedDuringTool: new Set<string>(),
        questionPending: new Set<string>(),
        log: { append: async (e: HookEventEntry) => void entries.push(e) },
      };
      return { entries, deps };
    }

    it('records the event, the rule that decided, and the status and marks around it', () => {
      const { entries, deps } = logged({ 'perch-aa': 'working' });
      applyHookEvent(deps, {
        sessionName: 'perch-aa',
        event: 'Stop',
        claude: { session_id: 'sid-1', ...runningTask, last_assistant_message: 'private' },
      });
      expect(entries).toEqual([
        {
          workspace: 'perch-aa',
          event: 'Stop',
          sessionId: 'sid-1',
          backgroundTasks: runningTask.background_tasks,
          reason: 'stop-background',
          before: { status: 'working', deferred: false, messagedLast: false, stagedLast: false, questionPending: false },
          after: { status: 'working', deferred: true, messagedLast: false, stagedLast: false, questionPending: false },
        },
      ]);
    });

    it('keeps the fields that place an event and never the conversation', () => {
      const { entries, deps } = logged();
      applyHookEvent(deps, {
        sessionName: 'perch-aa',
        event: 'PreToolUse',
        agent: 'codex',
        claude: { tool_name: 'Bash', tool_input: { command: 'cat secrets' }, agent_id: 'a1', prompt: 'hi' },
      });
      applyHookEvent(deps, { sessionName: 'perch-aa', event: 'Notification', claude: idlePrompt });
      applyHookEvent(deps, { sessionName: 'perch-aa', event: 'SessionStart', claude: { source: 'compact' } });
      applyHookEvent(deps, {
        sessionName: 'perch-aa',
        event: 'StopFailure',
        claude: { error: 'rate_limit', last_assistant_message: 'private' },
      });
      expect(entries.map(({ before: _b, after: _a, ...rest }) => rest)).toEqual([
        { workspace: 'perch-aa', event: 'PreToolUse', agent: 'codex', tool: 'Bash', subagent: true, reason: 'subagent-tool' },
        { workspace: 'perch-aa', event: 'Notification', notificationType: 'idle_prompt', reason: 'notification' },
        { workspace: 'perch-aa', event: 'SessionStart', source: 'compact', reason: 'compact' },
        { workspace: 'perch-aa', event: 'StopFailure', error: 'rate_limit', reason: 'stop-failure' },
      ]);
    });

    it('records a StopFailure error that is an object', () => {
      const { entries, deps } = logged();
      applyHookEvent(deps, { sessionName: 'perch-aa', event: 'StopFailure', claude: { error: { type: 'overloaded' } } });
      expect(entries[0]!.error).toBe('{"type":"overloaded"}');
    });

    it('trims long background task fields and caps their number', () => {
      const { entries, deps } = logged();
      const tasks = Array.from({ length: 30 }, (_, i) => ({ id: `b${i}`, type: 'shell', status: 'running', command: 'x'.repeat(500) }));
      applyHookEvent(deps, { sessionName: 'perch-aa', event: 'Stop', claude: { background_tasks: tasks } });
      const logged0 = entries[0]!.backgroundTasks as Array<{ command: string }>;
      expect(logged0).toHaveLength(20);
      expect(logged0[0]!.command.length).toBeLessThanOrEqual(201);
    });

    it('a failing log write neither throws nor changes the decision', () => {
      const f = fakeStore();
      const result = applyHookEvent(
        {
          store: f.store,
          deferred: new Set(),
          messagedLast: new Set(),
          sentDuringTool: new Set<string>(),
          stagedLast: new Set<string>(),
          stagedDuringTool: new Set<string>(),
          questionPending: new Set<string>(),
          log: { append: () => Promise.reject(new Error('disk full')) },
        },
        { sessionName: 'perch-aa', event: 'Stop' },
      );
      expect(result).toEqual({ workspaceId: 'perch-aa', status: 'needs-feedback' });
    });
  });

  it('holds a Codex question at needs-feedback until it is answered', () => {
    const f = fakeStore();
    const deps = { store: f.store, deferred: new Set<string>(), messagedLast: new Set<string>(), sentDuringTool: new Set<string>(), stagedLast: new Set<string>(), stagedDuringTool: new Set<string>(), questionPending: new Set<string>() };
    const ask = { tool_name: 'request_user_input_async' };
    const sleep = { tool_name: 'clocksleep' };
    const hook = (event: string, claude?: unknown) =>
      applyHookEvent(deps, { sessionName: 'perch-aa', event, claude, agent: 'codex' });
    hook('PreToolUse', ask);
    hook('PostToolUse', { ...ask, tool_response: '{"accepted":true}' });
    hook('PreToolUse', sleep);
    hook('PostToolUse', sleep);
    expect(f.sets).toEqual([['perch-aa', 'needs-feedback']]);
    hook('UserPromptSubmit');
    expect(deps.questionPending.has('perch-aa')).toBe(false);
    hook('PreToolUse', { tool_name: 'Bash' });
    expect(f.sets).toEqual([
      ['perch-aa', 'needs-feedback'],
      ['perch-aa', 'working'],
      ['perch-aa', 'working'],
    ]);
  });
  describe('a tarfa send made inside a tool call', () => {
    function setup() {
      const f = fakeStore();
      const deps = {
        store: f.store,
        deferred: new Set<string>(),
        messagedLast: new Set<string>(),
        sentDuringTool: new Set<string>(),
        stagedLast: new Set<string>(),
        stagedDuringTool: new Set<string>(),
        questionPending: new Set<string>(),
      };
      markSent(deps, 'perch-aa');
      return deps;
    }
    const post = { sessionName: 'perch-aa', event: 'PostToolUse', claude: { tool_name: 'Bash' } };

    it('send during a tool call survives that tool\'s PostToolUse', () => {
      const deps = setup();
      applyHookEvent(deps, post);
      expect(deps.messagedLast.has('perch-aa')).toBe(true);
      expect(deps.sentDuringTool.has('perch-aa')).toBe(false);
    });

    it('the next tool call after it clears the mark as before', () => {
      const deps = setup();
      applyHookEvent(deps, post);
      applyHookEvent(deps, post);
      expect(deps.messagedLast.has('perch-aa')).toBe(false);
    });

    it('a subagent\'s PostToolUse neither consumes nor clears it', () => {
      const deps = setup();
      applyHookEvent(deps, { ...post, claude: { tool_name: 'Bash', agent_id: 'sub1' } });
      expect(deps.messagedLast.has('perch-aa')).toBe(true);
      expect(deps.sentDuringTool.has('perch-aa')).toBe(true);
    });

    it('a SendMessage PostToolUse after it consumes the send mark', () => {
      const deps = setup();
      applyHookEvent(deps, { ...post, claude: { tool_name: 'SendMessage' } });
      expect(deps.messagedLast.has('perch-aa')).toBe(true);
      expect(deps.sentDuringTool.has('perch-aa')).toBe(false);
    });

    it('a prompt clears both', () => {
      const deps = setup();
      applyHookEvent(deps, { sessionName: 'perch-aa', event: 'UserPromptSubmit' });
      expect(deps.messagedLast.has('perch-aa')).toBe(false);
      expect(deps.sentDuringTool.has('perch-aa')).toBe(false);
    });

    describe('from Codex', () => {
      const codexPost = { ...post, agent: 'codex' };
      const codexPre = { sessionName: 'perch-aa', event: 'PreToolUse', claude: { tool_name: 'Bash' }, agent: 'codex' };

      // Codex 0.166: a `write_stdin` poll that sees an earlier command exit fires that command's
      // Bash PostToolUse, and a poll fires no PreToolUse. Only the order of events marks it.
      it('a poll\'s PostToolUse right after the send\'s keeps the mark through Stop', () => {
        const deps = setup();
        applyHookEvent(deps, codexPost);
        applyHookEvent(deps, codexPost);
        expect(deps.messagedLast.has('perch-aa')).toBe(true);
        expect(applyHookEvent(deps, { sessionName: 'perch-aa', event: 'Stop', agent: 'codex' })).toBeNull();
        expect(deps.deferred.has('perch-aa')).toBe(true);
      });

      it('a later tool call clears the mark as soon as it starts', () => {
        const deps = setup();
        applyHookEvent(deps, codexPost);
        applyHookEvent(deps, codexPre);
        expect(deps.messagedLast.has('perch-aa')).toBe(false);
        expect(deps.sentDuringTool.has('perch-aa')).toBe(false);
      });

      it('a subagent\'s PreToolUse does not count as the later call', () => {
        const deps = setup();
        applyHookEvent(deps, { ...codexPre, claude: { tool_name: 'Bash', agent_id: 'sub1' } });
        expect(deps.sentDuringTool.has('perch-aa')).toBe(true);
      });
    });

    it('Claude\'s PreToolUse leaves the send mark for its own PostToolUse', () => {
      const deps = setup();
      applyHookEvent(deps, { sessionName: 'perch-aa', event: 'PreToolUse', claude: { tool_name: 'Bash' } });
      expect(deps.sentDuringTool.has('perch-aa')).toBe(true);
    });

    it('logs the keep as tarfa-send', async () => {
      const deps = setup();
      const entries: HookEventEntry[] = [];
      applyHookEvent({ ...deps, log: { append: async (e: HookEventEntry) => void entries.push(e) } }, post);
      await Promise.resolve();
      expect(entries[0]?.reason).toBe('tarfa-send');
    });
  });

  describe('a tarfa stage made inside a tool call', () => {
    function setup() {
      const f = fakeStore({ 'perch-aa': 'working' });
      const deps = {
        store: f.store,
        deferred: new Set<string>(),
        messagedLast: new Set<string>(),
        sentDuringTool: new Set<string>(),
        stagedLast: new Set<string>(),
        stagedDuringTool: new Set<string>(),
        questionPending: new Set<string>(),
      };
      markStaged(deps, 'perch-aa');
      const hook = (event: string, claude?: unknown, agent?: string) =>
        applyHookEvent(deps, { sessionName: 'perch-aa', event, claude, agent });
      return { deps, hook, status: () => f.store.get('perch-aa') };
    }
    const bash = { tool_name: 'Bash' };

    it('marks both the turn and the running call', () => {
      const { deps } = setup();
      expect(deps.stagedLast.has('perch-aa')).toBe(true);
      expect(deps.stagedDuringTool.has('perch-aa')).toBe(true);
    });

    it('ends the turn working and deferred, and swallows the idle prompt', () => {
      const { deps, hook, status } = setup();
      hook('PostToolUse', bash);
      expect(deps.stagedLast.has('perch-aa')).toBe(true);
      expect(deps.stagedDuringTool.has('perch-aa')).toBe(false);
      expect(hook('Stop', {})).toBeNull();
      expect(status()).toBe('working');
      expect(deps.deferred.has('perch-aa')).toBe(true);
      expect(hook('Notification', idlePrompt)).toBeNull();
      expect(status()).toBe('working');
    });

    it('a later tool call ends the wait', () => {
      const { deps, hook, status } = setup();
      hook('PostToolUse', bash);
      hook('PreToolUse', bash);
      expect(deps.stagedLast.has('perch-aa')).toBe(false);
      hook('Stop', {});
      expect(status()).toBe('needs-feedback');
    });

    it('a send and a stage in one call are both consumed by its PostToolUse', () => {
      const { deps, hook, status } = setup();
      markSent(deps, 'perch-aa');
      hook('PostToolUse', bash);
      hook('PreToolUse', { tool_name: 'Write' });
      hook('PostToolUse', { tool_name: 'Write' });
      hook('Stop', {});
      expect(status()).toBe('needs-feedback');
      expect(deps.messagedLast.has('perch-aa')).toBe(false);
      expect(deps.sentDuringTool.has('perch-aa')).toBe(false);
      expect(deps.stagedLast.has('perch-aa')).toBe(false);
      expect(deps.stagedDuringTool.has('perch-aa')).toBe(false);
    });

    it('a prompt clears both', () => {
      const { deps, hook } = setup();
      hook('UserPromptSubmit');
      expect(deps.stagedLast.has('perch-aa')).toBe(false);
      expect(deps.stagedDuringTool.has('perch-aa')).toBe(false);
    });

    it('logs the keep as tarfa-stage and the mark in the entry', async () => {
      const { deps } = setup();
      const entries: HookEventEntry[] = [];
      applyHookEvent(
        { ...deps, log: { append: async (e: HookEventEntry) => void entries.push(e) } },
        { sessionName: 'perch-aa', event: 'PostToolUse', claude: bash },
      );
      await Promise.resolve();
      expect(entries[0]?.reason).toBe('tarfa-stage');
      expect(entries[0]?.after.stagedLast).toBe(true);
    });

    describe('from Codex', () => {
      it("a poll's PostToolUse keeps the mark through Stop", () => {
        const { deps, hook } = setup();
        hook('PostToolUse', bash, 'codex');
        hook('PostToolUse', bash, 'codex');
        expect(hook('Stop', {}, 'codex')).toBeNull();
        expect(deps.deferred.has('perch-aa')).toBe(true);
      });

      it('a later tool call clears the mark as soon as it starts', () => {
        const { deps, hook } = setup();
        hook('PostToolUse', bash, 'codex');
        hook('PreToolUse', bash, 'codex');
        expect(deps.stagedLast.has('perch-aa')).toBe(false);
        expect(deps.stagedDuringTool.has('perch-aa')).toBe(false);
      });
    });
  });

  // Pi posts its hooks from a queue, so the send's own PreToolUse may land after the send.
  it('keeps the send mark against a PreToolUse landing while the send is pending', () => {
    const f = fakeStore();
    const marks = { store: f.store, deferred: new Set<string>(), messagedLast: new Set<string>(), sentDuringTool: new Set<string>(), stagedLast: new Set<string>(), stagedDuringTool: new Set<string>(), questionPending: new Set<string>() };
    markSent(marks, 'perch-aa');
    applyHookEvent(marks, { sessionName: 'perch-aa', event: 'PreToolUse', claude: { tool_name: 'bash' } });
    expect(marks.messagedLast.has('perch-aa')).toBe(true);
  });

  // A child that sends a progress note and starts a long test is not waiting on its orchestrator.
  it('keeps the send mark through the send\'s own PostToolUse, and drops it when the next tool starts', () => {
    const f = fakeStore();
    const marks = { store: f.store, deferred: new Set<string>(), messagedLast: new Set<string>(), sentDuringTool: new Set<string>(), stagedLast: new Set<string>(), stagedDuringTool: new Set<string>(), questionPending: new Set<string>() };
    const hook = (event: string) => applyHookEvent(marks, { sessionName: 'perch-aa', event, claude: { tool_name: 'Bash' } });
    hook('PreToolUse');
    markSent(marks, 'perch-aa');
    hook('PostToolUse');
    expect(marks.messagedLast.has('perch-aa')).toBe(true);
    hook('PreToolUse');
    expect(marks.messagedLast.has('perch-aa')).toBe(false);
  });
});

describe('applyHookEvent dismissal', () => {
  const deps = (f: ReturnType<typeof fakeStore>, dismissed: Set<string>, deferred = new Set<string>(), log?: { append: (e: HookEventEntry) => Promise<void> }) => ({
    store: f.store,
    deferred,
    dismissed,
    messagedLast: new Set<string>(),
    sentDuringTool: new Set<string>(),
    stagedLast: new Set<string>(),
    stagedDuringTool: new Set<string>(),
    questionPending: new Set<string>(),
    ...(log ? { log } : {}),
  });

  it('swallows the idle prompt of a dismissed session, keeps the mark, and never touches the deferral', () => {
    const f = fakeStore({ 'perch-aa': 'needs-feedback' });
    const dismissed = new Set(['perch-aa']);
    const deferred = new Set<string>();
    const entries: HookEventEntry[] = [];
    const result = applyHookEvent(deps(f, dismissed, deferred, { append: async (e) => void entries.push(e) }), {
      sessionName: 'perch-aa',
      event: 'Notification',
      claude: idlePrompt,
    });
    expect(result).toBeNull();
    expect(dismissed.has('perch-aa')).toBe(true);
    expect(deferred.size).toBe(0);
    expect(entries[0]).toMatchObject({ reason: 'idle-suppressed', before: { dismissed: true }, after: { dismissed: true } });
  });

  it('ends the dismissal on the next prompt, tool call, turn end or session start', () => {
    for (const event of ['UserPromptSubmit', 'PreToolUse', 'Stop', 'StopFailure', 'SessionStart']) {
      const f = fakeStore({ 'perch-aa': 'needs-feedback' });
      const dismissed = new Set(['perch-aa']);
      applyHookEvent(deps(f, dismissed), { sessionName: 'perch-aa', event, claude: { tool_name: 'Bash', source: 'startup' } });
      expect(dismissed.has('perch-aa'), event).toBe(false);
    }
  });

  it('a prompt after a dismissal lets the next turn end ask again', () => {
    const f = fakeStore({ 'perch-aa': 'needs-feedback' });
    const dismissed = new Set(['perch-aa']);
    applyHookEvent(deps(f, dismissed), { sessionName: 'perch-aa', event: 'UserPromptSubmit' });
    applyHookEvent(deps(f, dismissed), { sessionName: 'perch-aa', event: 'Stop', claude: {} });
    applyHookEvent(deps(f, dismissed), { sessionName: 'perch-aa', event: 'Notification', claude: idlePrompt });
    expect(f.store.get('perch-aa')).toBe('needs-feedback');
  });
});

describe('applyHookEvent on a waiting stage', () => {
  const setup = (kind: 'active' | 'waiting' | 'done') => {
    const f = fakeStore({ 'perch-aa': 'working' });
    const store = { ...f.store, getStage: () => ({ name: 'Blocked', kind, since: 1 }) };
    const deps = { store, deferred: new Set<string>(), messagedLast: new Set<string>(), sentDuringTool: new Set<string>(), stagedLast: new Set<string>(), stagedDuringTool: new Set<string>(), questionPending: new Set<string>() };
    return { f, deps };
  };

  // A row the maintainer filed under a waiting stage stays there when a turn simply ends.
  it('holds a turn end working and marks it waiting', () => {
    const { f, deps } = setup('waiting');
    applyHookEvent(deps, { sessionName: 'perch-aa', event: 'Stop' });
    expect(f.sets).toEqual([]);
    expect(deps.stagedLast.has('perch-aa')).toBe(true);
    expect(deps.deferred.has('perch-aa')).toBe(true);
  });

  it('still raises needs-feedback for a question or a permission prompt', () => {
    const { f, deps } = setup('waiting');
    applyHookEvent(deps, { sessionName: 'perch-aa', event: 'PreToolUse', claude: { tool_name: 'AskUserQuestion' } });
    applyHookEvent(deps, { sessionName: 'perch-aa', event: 'Notification', claude: { notification_type: 'permission_prompt' } });
    expect(f.sets.map(([, s]) => s)).toEqual(['needs-feedback', 'needs-feedback']);
  });

  it('ends a turn as usual on an active or done stage', () => {
    for (const kind of ['active', 'done'] as const) {
      const { f, deps } = setup(kind);
      applyHookEvent(deps, { sessionName: 'perch-aa', event: 'Stop' });
      expect(f.sets).toEqual([['perch-aa', 'needs-feedback']]);
      expect(deps.stagedLast.has('perch-aa')).toBe(false);
    }
  });
});

describe('applyHookEvent turn-ended mark', () => {
  const runningShell = { background_tasks: [{ id: 'b1', type: 'shell', status: 'running' }] };
  const setup = (marked = false) => {
    const f = fakeStore({ 'perch-aa': 'working' });
    const turnEnded = new Set<string>(marked ? ['perch-aa'] : []);
    const entries: HookEventEntry[] = [];
    const deps = { store: f.store, deferred: new Set<string>(), messagedLast: new Set<string>(), sentDuringTool: new Set<string>(), stagedLast: new Set<string>(), stagedDuringTool: new Set<string>(), questionPending: new Set<string>(), turnEnded, log: { append: async (e: HookEventEntry) => void entries.push(e) } };
    const hook = (event: string, claude: unknown = {}) => applyHookEvent(deps, { sessionName: 'perch-aa', event, claude });
    return { f, deps, turnEnded, entries, hook };
  };

  it('is set by a turn that ends on background work, and logged', () => {
    const { f, turnEnded, entries, hook } = setup();
    hook('Stop', runningShell);
    expect(turnEnded.has('perch-aa')).toBe(true);
    expect(f.sets).toEqual([]);
    expect(entries[0]).toMatchObject({ before: { turnEnded: false }, after: { turnEnded: true } });
  });

  it('is set by a turn that ends on a message to another session', () => {
    const { turnEnded, hook } = setup();
    hook('PostToolUse', { tool_name: 'SendMessage' });
    hook('Stop');
    expect(turnEnded.has('perch-aa')).toBe(true);
  });

  it('is cleared by whatever starts or really ends a turn', () => {
    for (const [event, claude] of [
      ['UserPromptSubmit', {}],
      ['PreToolUse', { tool_name: 'Bash' }],
      ['PostToolUse', { tool_name: 'Bash' }],
      ['Stop', {}],
      ['Stop', { ...runningShell, last_assistant_message: 'Shall I?' }],
      ['StopFailure', {}],
      ['SessionStart', { source: 'resume' }],
    ] as const) {
      const { turnEnded, hook } = setup(true);
      hook(event, claude);
      expect(turnEnded.has('perch-aa'), event).toBe(false);
    }
  });

  it('survives what happens while the turn stays over', () => {
    for (const [event, claude] of [
      ['PreToolUse', { tool_name: 'Bash', agent_id: 'a1' }],
      ['PostToolUse', { tool_name: 'Bash', agent_id: 'a1' }],
      ['SessionStart', { source: 'compact' }],
      ['Notification', { notification_type: 'permission_prompt' }],
      ['PermissionRequest', {}],
    ] as const) {
      const { turnEnded, hook } = setup(true);
      hook(event, claude);
      expect(turnEnded.has('perch-aa'), event).toBe(true);
    }
  });

  // Claude Code sends this 60 s after every Stop, so a mark it cleared would last a minute.
  it('survives the idle prompt that follows its Stop', () => {
    const { turnEnded, entries, hook } = setup();
    hook('Stop', runningShell);
    hook('Notification', idlePrompt);
    expect(entries.at(-1)?.reason).toBe('idle-suppressed');
    expect(turnEnded.has('perch-aa')).toBe(true);
  });

  it('never logs the closing message a question was read from', () => {
    const { entries, hook } = setup();
    hook('Stop', { ...runningShell, last_assistant_message: 'private, shall I?' });
    expect(entries[0]?.reason).toBe('stop-question');
    expect(JSON.stringify(entries)).not.toContain('private');
  });
});
