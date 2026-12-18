import { describe, it, expect, vi } from 'vitest';
import { spawnWorkspace, startBoxedWorkspace, type SpawnWorkspaceDeps } from './spawn-workspace';
import { BoxExistsError } from '@tarfa/box/name';
import type { BoxLaunch, Extra } from '../ports/box-backend-port';
import { boxAttachLoop } from './box-attach-loop';

const DIR = '/home/u/.tarfa/spawn';

function makeDeps(overrides: Partial<SpawnWorkspaceDeps> = {}) {
  const files = new Map<string, string>();
  const tmux = {
    createSession: vi.fn(async (_input: { name: string; cwd: string; command: string; parent?: string; box?: string; storedCommand?: string; codexThread?: string; env?: Record<string, string> }) => {}),
    setPaneTitle: vi.fn(async (_name: string, _title: string) => {}),
    hasSession: vi.fn(async (_name: string) => true),
    supportsTitleLock: vi.fn(async () => true),
  };
  const sleep = vi.fn(async (_ms: number) => {});
  const codex = {
    home: vi.fn(async () => '/srv/codex'),
    versions: vi.fn(async () => ({ cli: '0.166.0', appServer: '0.166.0' })),
    createThread: vi.fn(async (_input: { cwd: string; model?: string; developerInstructions?: string; firstMessage: string }) => 'th-1'),
  };
  const boxes = {
    available: vi.fn(async () => true),
    start: vi.fn(async (_name: string, _projectPath: string, _launch: BoxLaunch, _extras: Extra[]) => {}),
    attachArgv: vi.fn((name: string) => ['ssh', '-t', `attach ${name}`]),
    attachProxyArgv: vi.fn(() => ['/bin/node', '/agent/proxy.js']),
    collect: vi.fn(async () => ({ fetched: 0, removed: true })),
    list: vi.fn(async () => [] as string[]),
    branches: vi.fn(async (_projectPath: string) => [] as string[]),
    remove: vi.fn(async (_name: string) => {}),
    installChannel: async () => undefined,
    readChannel: () => ({ onData: () => undefined, onEnd: () => undefined, pause: () => undefined, resume: () => undefined, stop: () => undefined }),
    deliverInto: async () => ({ ok: true as const }),
    replyInto: async () => undefined,
  };
  const deps: SpawnWorkspaceDeps = {
    codex,
    boxes,
    tmux,
    files: {
      ensureDir: vi.fn(async () => {}),
      exists: async (path) => files.has(path),
      writeFile: async (path, bytes) => {
        files.set(path, new TextDecoder().decode(bytes));
      },
    },
    resolveDirectory: async (path) => (path === '/w/proj' || path === 'proj' ? '/w/proj' : null),
    ids: { next: async () => 'perch-a1b2c3' },
    nonce: () => 'n0nce',
    sleep,
    spawnDir: DIR,
    ...overrides,
  };
  return { deps, tmux, files, sleep, codex, boxes };
}

const created = (tmux: ReturnType<typeof makeDeps>['tmux']) => tmux.createSession.mock.calls[0]![0];

describe('spawnWorkspace', () => {
  it('names the workspace perch-<6 hex> and returns the id', async () => {
    const { deps, tmux } = makeDeps();
    expect(await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'Do it.' })).toBe('perch-a1b2c3');
    expect(created(tmux).name).toBe('perch-a1b2c3');
  });

  // `tmux new-session -c` silently runs in $HOME when the cwd is missing.
  it('starts in the resolved directory, and refuses one that is not a directory', async () => {
    const { deps, tmux } = makeDeps();
    await spawnWorkspace(deps, { projectPath: 'proj', brief: 'b' });
    expect(created(tmux).cwd).toBe('/w/proj');
    await expect(spawnWorkspace(deps, { projectPath: '/nope', brief: 'b' })).rejects.toThrow('not a directory: /nope');
  });

  it('refuses a whitespace-only brief before creating anything', async () => {
    const { deps, tmux } = makeDeps();
    await expect(spawnWorkspace(deps, { projectPath: '/w/proj', brief: ' \n\t ' })).rejects.toThrow(/empty brief/);
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  it('writes the brief to <spawnDir>/<nonce>.md, trailing newlines trimmed to one', async () => {
    const { deps, files } = makeDeps();
    await spawnWorkspace(deps, { projectPath: '/w/proj', brief: "don't `x` $y\nline 2\n\n" });
    expect(deps.files.ensureDir).toHaveBeenCalledWith(DIR);
    expect(files.get(`${DIR}/n0nce.md`)).toBe("don't `x` $y\nline 2\n");
  });

  // The whole design: the brief never enters the command string, only a fixed path does.
  it('launches claude on the brief file, never on the brief text', async () => {
    const { deps, tmux } = makeDeps();
    await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'Hostile $(whoami) `id`' });
    expect(created(tmux).command).toBe(`claude --model 'opus[1m]' --name perch-a1b2c3 "$(cat '${DIR}/n0nce.md')"`);
    expect(created(tmux).command).not.toContain('whoami');
  });

  // resumeCommand splits this to build the unpark command; the brief would be re-submitted.
  it('stores @tarfa_command as the base command, without the brief', async () => {
    const { deps, tmux } = makeDeps();
    await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', model: 'sonnet[1m]' });
    expect(created(tmux).storedCommand).toBe("claude --model 'sonnet[1m]' --name perch-a1b2c3");
  });

  it('refuses a model that would break its quotes', async () => {
    const { deps } = makeDeps();
    await expect(spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', model: "x' ; rm" })).rejects.toThrow(/model/);
  });

  it('runs the launcher it is given', async () => {
    const { deps, tmux } = makeDeps({ launcher: '/t/fake-claude' });
    await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b' });
    expect(created(tmux).command.startsWith("/t/fake-claude --model 'opus[1m]'")).toBe(true);
  });

  describe('--title', () => {
    it('sets the pane title with the status glyph, and stops Claude Code renaming it', async () => {
      const { deps, tmux } = makeDeps();
      await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', title: 'story 9' });
      expect(tmux.setPaneTitle).toHaveBeenCalledWith('perch-a1b2c3', '✳ story 9');
      expect(created(tmux).command.startsWith('CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1 claude ')).toBe(true);
      expect(created(tmux).storedCommand).toBe("claude --model 'opus[1m]' --name perch-a1b2c3");
    });

    it('leaves both alone without one', async () => {
      const { deps, tmux } = makeDeps();
      await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b' });
      expect(tmux.setPaneTitle).not.toHaveBeenCalled();
      expect(created(tmux).command).not.toContain('CLAUDE_CODE_DISABLE_TERMINAL_TITLE');
    });

    // The env switch also silences Claude's OSC 7501 status, so where tmux can refuse the
    // title itself (allow-set-title, tmux 3.5+) the pane is locked instead, before the title.
    it('locks the pane title instead when tmux can, so Claude still reports its status', async () => {
      const order: string[] = [];
      const lockPaneTitle = vi.fn(async (_name: string) => void order.push('lock'));
      const { deps, tmux } = makeDeps();
      tmux.setPaneTitle.mockImplementation(async () => void order.push('title'));
      deps.tmux = { ...tmux, supportsTitleLock: async () => true, lockPaneTitle };
      await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', title: 'story 9' });
      expect(created(tmux).command).not.toContain('CLAUDE_CODE_DISABLE_TERMINAL_TITLE');
      expect(lockPaneTitle).toHaveBeenCalledWith('perch-a1b2c3');
      expect(order).toEqual(['lock', 'title']);
    });

    it('keeps the env switch where tmux cannot lock the title', async () => {
      const lockPaneTitle = vi.fn(async (_name: string) => {});
      const { deps, tmux } = makeDeps();
      deps.tmux = { ...tmux, supportsTitleLock: async () => false, lockPaneTitle };
      await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', title: 'story 9' });
      expect(created(tmux).command.startsWith('CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1 claude ')).toBe(true);
      expect(lockPaneTitle).not.toHaveBeenCalled();
    });
  });

  describe('a child', () => {
    const parent = { id: 'perch-p00001' };
    const settings = `${DIR}/n0nce.settings.json`;

    it('records its parent on the session', async () => {
      const { deps, tmux } = makeDeps();
      await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', parent });
      expect(created(tmux).parent).toBe('perch-p00001');
    });

    it('passes --settings in both the launched and the stored command', async () => {
      const { deps, tmux } = makeDeps();
      await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', parent });
      expect(created(tmux).storedCommand).toBe(`claude --model 'opus[1m]' --name perch-a1b2c3 --settings ${settings}`);
      expect(created(tmux).command).toBe(`claude --model 'opus[1m]' --name perch-a1b2c3 --settings ${settings} "$(cat '${DIR}/n0nce.md')"`);
    });

    it('writes a hook that denies questions and plan mode, naming the parent', async () => {
      const { deps, files } = makeDeps();
      await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', parent });
      const hooks = JSON.parse(files.get(settings)!) as {
        hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }> };
      };
      expect(hooks.hooks.PreToolUse).toEqual([
        {
          matcher: 'AskUserQuestion|EnterPlanMode|ExitPlanMode',
          hooks: [{ type: 'command', command: `cat >/dev/null; cat ${DIR}/n0nce.deny.json` }],
        },
      ]);
      const deny = JSON.parse(files.get(`${DIR}/n0nce.deny.json`)!) as {
        hookSpecificOutput: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string };
      };
      expect(deny.hookSpecificOutput.hookEventName).toBe('PreToolUse');
      expect(deny.hookSpecificOutput.permissionDecision).toBe('deny');
    });

    it('the deny reason names tarfa send and the parent id', async () => {
      const { deps, files } = makeDeps();
      await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', parent });
      const reason = (JSON.parse(files.get(`${DIR}/n0nce.deny.json`)!) as { hookSpecificOutput: { permissionDecisionReason: string } })
        .hookSpecificOutput.permissionDecisionReason;
      expect(reason).toContain('tarfa send perch-p00001 "');
      expect(reason).not.toContain('SendMessage');
    });

    it('appends a footer telling it to ask the parent with tarfa send', async () => {
      const { deps, files } = makeDeps();
      await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'Do the thing.', parent });
      const brief = files.get(`${DIR}/n0nce.md`)!;
      expect(brief.startsWith('Do the thing.\n\n---\n')).toBe(true);
      expect(brief).toContain('workspace perch-p00001');
      expect(brief).toContain('tarfa send perch-p00001 "');
      expect(brief).not.toContain('SendMessage');
      expect(brief).toContain('A permission prompt is the exception');
      expect(brief).toContain('final report');
    });

    // The parent id lands unquoted in the child's hook files and brief.
    it('refuses a parent id with characters an id never has', async () => {
      const { deps } = makeDeps();
      await expect(spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', parent: { id: 'main; x' } })).rejects.toThrow(/parent/);
    });

    // The settings path lands unquoted in @tarfa_command, which unpark splits on whitespace.
    it('refuses a spawn directory a command line would split', async () => {
      const { deps, tmux } = makeDeps({ spawnDir: '/home/a b/.tarfa/spawn' });
      await expect(spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', parent })).rejects.toThrow(/spawn directory/);
      expect(tmux.createSession).not.toHaveBeenCalled();
    });

    it('writes no settings and no footer for a workspace without a parent', async () => {
      const { deps, files, tmux } = makeDeps();
      await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b' });
      expect([...files.keys()]).toEqual([`${DIR}/n0nce.md`]);
      expect(files.get(`${DIR}/n0nce.md`)).toBe('b\n');
      expect(created(tmux).parent).toBeUndefined();
    });
  });

  it('accepts a spawn directory with a space when there is no parent (the brief path is quoted)', async () => {
    const { deps } = makeDeps({ spawnDir: '/home/a b/.tarfa/spawn' });
    await expect(spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b' })).resolves.toBe('perch-a1b2c3');
  });

  it("refuses a spawn directory with a quote, which would end the brief path's quotes", async () => {
    const { deps } = makeDeps({ spawnDir: "/home/o'neil/.tarfa/spawn" });
    await expect(spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b' })).rejects.toThrow(/spawn directory/);
  });

  // A command the login shell rejects kills the pane at once, and tmux drops the session.
  it('checks the session is still alive two seconds after launch', async () => {
    const { deps, tmux, sleep } = makeDeps();
    tmux.hasSession.mockResolvedValue(false);
    await expect(spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b' })).rejects.toThrow(
      `workspace perch-a1b2c3 died on launch (brief kept at ${DIR}/n0nce.md)`,
    );
    expect(sleep).toHaveBeenCalledWith(2000);
    expect(sleep.mock.invocationCallOrder[0]!).toBeLessThan(tmux.hasSession.mock.invocationCallOrder[0]!);
  });

  describe('--cli codex', () => {
    const parent = { id: 'perch-p00001' };

    it('spawns a codex child with its thread recorded and @tarfa_parent set', async () => {
      const { deps, tmux, codex } = makeDeps();
      await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'Do $(it).', cli: 'codex', parent, model: 'gpt-5.5' });
      const thread = codex.createThread.mock.calls[0]![0];
      expect(thread.cwd).toBe('/w/proj');
      expect(thread.model).toBe('gpt-5.5');
      expect(thread.firstMessage).toBe('Do $(it).');
      expect(thread.developerInstructions).toContain('orchestrator workspace perch-p00001');
      expect(thread.developerInstructions).toContain('tarfa send perch-p00001 "');
      expect(thread.developerInstructions).toContain('escalated');
      expect(thread.developerInstructions).toContain('[Tarfa message — from your ORCHESTRATOR]');
      expect(thread.developerInstructions).toContain('[Tarfa message — from your LEAD]');
      expect(created(tmux)).toMatchObject({ name: 'perch-a1b2c3', cwd: '/w/proj', parent: 'perch-p00001', codexThread: 'th-1' });
    });

    it('starts the pane under the CODEX_HOME the thread was created in', async () => {
      const { deps, tmux } = makeDeps();
      await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', cli: 'codex' });
      expect(created(tmux).env).toEqual({ CODEX_HOME: '/srv/codex' });
    });

    // Any -c / --enable / --search / --no-daemon makes the TUI hold the thread itself.
    it('launches and stores exactly codex resume <thread id>', async () => {
      const { deps, tmux } = makeDeps();
      await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', cli: 'codex', title: 'T' });
      expect(created(tmux).command).toBe('codex resume th-1');
      // No separate stored command: @tarfa_command records the launch itself.
      expect(created(tmux).storedCommand ?? created(tmux).command).toBe('codex resume th-1');
      expect(tmux.setPaneTitle).toHaveBeenCalledWith('perch-a1b2c3', '✳ T');
    });

    it('gives a codex spawn without a parent no developer instructions and no model of its own', async () => {
      const { deps, tmux, codex, files } = makeDeps();
      await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', cli: 'codex' });
      expect(codex.createThread.mock.calls[0]![0]).toEqual({ cwd: '/w/proj', firstMessage: 'b' });
      expect(created(tmux).parent).toBeUndefined();
      // The brief travels over JSON-RPC, never through a file or the command line.
      expect(files.size).toBe(0);
    });

    // An update chooser would block the TUI before it ever attaches to the thread.
    it('refuses a CLI and app server of different versions before anything exists', async () => {
      const { deps, tmux, codex, files } = makeDeps();
      codex.versions.mockResolvedValue({ cli: '0.163.0', appServer: '0.166.0' });
      await expect(spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', cli: 'codex', parent })).rejects.toThrow(
        'the Codex CLI (0.163.0) and its app server (0.166.0) differ: update codex first',
      );
      expect(codex.createThread).not.toHaveBeenCalled();
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(files.size).toBe(0);
    });

    it('creates one thread even when the first id is taken', async () => {
      const { deps, tmux, codex } = makeDeps();
      const { DuplicateSessionError } = await import('../ports/tmux-port');
      tmux.createSession.mockRejectedValueOnce(new DuplicateSessionError('perch-a1b2c3'));
      let n = 0;
      deps.ids = { next: async () => (n++ === 0 ? 'perch-a1b2c3' : 'perch-a1b2c4') };
      await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', cli: 'codex' });
      expect(codex.createThread).toHaveBeenCalledTimes(1);
    });
  });

  describe('--cli pi', () => {
    const parent = { id: 'perch-p00001' };

    it('spawns a pi child through pi-reviewed', async () => {
      const { deps, tmux, files } = makeDeps();
      await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'Do it.', cli: 'pi', parent, model: 'anthropic/claude-sonnet-4:high' });
      expect(created(tmux).command).toBe(`pi-reviewed --model 'anthropic/claude-sonnet-4:high' "$(cat '${DIR}/n0nce.md')"`);
      expect(created(tmux).storedCommand).toBe("pi-reviewed --model 'anthropic/claude-sonnet-4:high'");
      expect(created(tmux).parent).toBe('perch-p00001');
      expect([...files.keys()]).toEqual([`${DIR}/n0nce.md`]);
      const brief = files.get(`${DIR}/n0nce.md`)!;
      expect(brief).toContain('tarfa send perch-p00001 "');
      expect(brief).not.toContain('SendMessage');
    });

    it('runs pi-reviewed with no model of its own when none is given', async () => {
      const { deps, tmux } = makeDeps();
      await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', cli: 'pi', title: 'T' });
      expect(created(tmux).command).toBe(`pi-reviewed "$(cat '${DIR}/n0nce.md')"`);
      expect(created(tmux).storedCommand).toBe('pi-reviewed');
    });
  });

  describe('--box', () => {
    const box = { extras: [{ hostPath: '/srv/data', boxPath: '/data' }] };
    const parent = { id: 'perch-p00001' };

    // A box backend that refuses a name already used, as docker does, and can hide boxes from
    // `list` to play a create in another process that the pick could not see.
    function conflictingBoxes(boxes: ReturnType<typeof makeDeps>['boxes'], opts: { listed: boolean }) {
      const made = new Set<string>();
      boxes.start.mockImplementation(async (name: string) => {
        await Promise.resolve();
        if (made.has(name)) throw new BoxExistsError(name);
        made.add(name);
      });
      boxes.list.mockImplementation(async () => (opts.listed ? [...made] : []));
      return made;
    }
    const freshId = (taken?: ReadonlySet<string>) => ['acme-1', 'acme-2', 'acme-3'].find((id) => !taken?.has(id))!;

    it('never removes a box another create made under the same name, and says why it refused', async () => {
      const { deps, boxes } = makeDeps({ ids: { next: async (_path, taken) => freshId(taken) } });
      const made = conflictingBoxes(boxes, { listed: false });
      const [first, second] = await Promise.allSettled([
        startBoxedWorkspace(deps, { cwd: '/w/proj', brief: '', model: 'opus[1m]', extras: [] }),
        startBoxedWorkspace(deps, { cwd: '/w/proj', brief: '', model: 'opus[1m]', extras: [] }),
      ]);
      expect(first).toEqual({ status: 'fulfilled', value: 'acme-1' });
      expect(second).toMatchObject({ status: 'rejected', reason: { message: 'box acme-1 was taken by another create while this one started; it was left alone: try again' } });
      expect(boxes.remove).not.toHaveBeenCalled();
      expect([...made]).toEqual(['acme-1']);
    });

    it('gives concurrent creates in one agent their own boxes', async () => {
      const { deps, boxes, tmux } = makeDeps({ ids: { next: async (_path, taken) => freshId(taken) } });
      conflictingBoxes(boxes, { listed: true });
      const ids = await Promise.all([
        startBoxedWorkspace(deps, { cwd: '/w/proj', brief: '', model: 'opus[1m]', extras: [] }),
        startBoxedWorkspace(deps, { cwd: '/w/proj', brief: '', model: 'opus[1m]', extras: [] }),
      ]);
      expect(ids).toEqual(['acme-1', 'acme-2']);
      expect(tmux.createSession.mock.calls.map(([s]) => s.box)).toEqual(['acme-1', 'acme-2']);
      expect(boxes.remove).not.toHaveBeenCalled();
    });

    it('starts the box with the brief before the session, which only attaches to it', async () => {
      const { deps, tmux, boxes, files } = makeDeps();
      const order: string[] = [];
      boxes.start.mockImplementation(async () => void order.push('start'));
      tmux.createSession.mockImplementation(async () => void order.push('session'));
      const id = await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'Do it $(whoami)\n\n', box });
      expect(id).toBe('perch-a1b2c3');
      expect(order).toEqual(['start', 'session']);
      expect(boxes.start).toHaveBeenCalledWith(id, '/w/proj', { brief: 'Do it $(whoami)', model: 'opus[1m]', name: id }, box.extras);
      expect(created(tmux)).toEqual({
        name: id,
        cwd: '/w/proj',
        command: boxAttachLoop(['/bin/node', '/agent/proxy.js'], ['ssh', '-t', `attach ${id}`]),
        storedCommand: 'box',
        box: id,
      });
      expect(files.size).toBe(0);
    });

    it('passes the model it is given', async () => {
      const { deps, boxes } = makeDeps();
      await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', model: 'sonnet[1m]', box });
      expect(boxes.start.mock.calls[0]![2].model).toBe('sonnet[1m]');
    });

    it('picks an id no box holds', async () => {
      const { deps, boxes } = makeDeps();
      boxes.list.mockResolvedValue(['proj-1']);
      const next = vi.fn(async (_path: string, taken?: ReadonlySet<string>) => (taken?.has('proj-1') ? 'proj-2' : 'proj-1'));
      deps.ids = { next };
      expect(await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', box })).toBe('proj-2');
      expect(boxes.start.mock.calls[0]![0]).toBe('proj-2');
    });

    it('skips an id with a leftover box/<id> branch', async () => {
      const { deps, boxes } = makeDeps();
      boxes.branches.mockResolvedValue(['proj-1']);
      const next = vi.fn(async (_path: string, taken?: ReadonlySet<string>) => (taken?.has('proj-1') ? 'proj-2' : 'proj-1'));
      deps.ids = { next };
      expect(await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', box })).toBe('proj-2');
      expect(boxes.branches).toHaveBeenCalledWith('/w/proj');
    });

    it('asks tmux about the title lock before starting the box', async () => {
      const { deps, boxes } = makeDeps();
      const order: string[] = [];
      deps.tmux = { ...deps.tmux, lockPaneTitle: async () => {}, supportsTitleLock: async () => {
          order.push('lock?');
          return true;
        } };
      boxes.start.mockImplementation(async () => void order.push('start'));
      await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', title: 'T', box });
      expect(order).toEqual(['lock?', 'start']);
    });

    it('gives a child one footer: questions and the final report go to its parent with tarfa send, and no settings file', async () => {
      const { deps, tmux, boxes, files } = makeDeps();
      await spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', parent, box });
      const brief = boxes.start.mock.calls[0]![2].brief;
      expect(brief).toContain('You were launched by the orchestrator workspace perch-p00001');
      expect(brief).toContain('AskUserQuestion');
      expect(brief).toContain('tarfa send perch-p00001 "');
      expect(brief).toContain('final report');
      expect(brief).not.toContain('final answer');
      expect(brief).not.toContain('A permission prompt is the exception');
      expect(brief.match(/---/g)).toHaveLength(1);
      expect(created(tmux).parent).toBe('perch-p00001');
      expect(created(tmux).command).not.toContain('--settings');
      expect(files.size).toBe(0);
    });

    it('needs the box VM, and starts nothing without it', async () => {
      const { deps, tmux, boxes } = makeDeps();
      boxes.available.mockResolvedValue(false);
      await expect(spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', box })).rejects.toThrow(
        'boxed workspaces need the box VM: run pnpm box vm up',
      );
      expect(boxes.start).not.toHaveBeenCalled();
      expect(tmux.createSession).not.toHaveBeenCalled();
    });

    it('needs a tmux that can lock a pane title, and starts nothing without one', async () => {
      const { deps, tmux, boxes } = makeDeps();
      tmux.supportsTitleLock.mockResolvedValue(false);
      await expect(spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', box })).rejects.toThrow(
        'boxed workspaces need tmux 3.5 or later, which can stop the box from renaming its workspace',
      );
      expect(boxes.start).not.toHaveBeenCalled();
      expect(tmux.createSession).not.toHaveBeenCalled();
    });

    it('refuses without a box backend', async () => {
      const { deps, tmux } = makeDeps();
      delete deps.boxes;
      await expect(spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', box })).rejects.toThrow('this agent cannot start boxes');
      expect(tmux.createSession).not.toHaveBeenCalled();
    });

    it('creates no session when the box fails to start, and says why', async () => {
      const { deps, tmux, boxes } = makeDeps();
      boxes.start.mockRejectedValue(new Error('image box:latest is not built: run pnpm box image build'));
      await expect(spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', box })).rejects.toThrow('image box:latest is not built');
      expect(tmux.createSession).not.toHaveBeenCalled();
      expect(boxes.remove).not.toHaveBeenCalled();
    });

    it('refuses an id a box cannot be named by, before starting one', async () => {
      const { deps, tmux, boxes } = makeDeps();
      deps.ids = { next: async () => '2024_notes-1' };
      await expect(spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', box })).rejects.toThrow(
        /workspace id 2024_notes-1 cannot name a box/,
      );
      expect(boxes.start).not.toHaveBeenCalled();
      expect(tmux.createSession).not.toHaveBeenCalled();
    });

    it('refuses --cli codex and pi', async () => {
      const { deps, boxes } = makeDeps();
      for (const cli of ['codex', 'pi'] as const) {
        await expect(spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', cli, box })).rejects.toThrow('--box supports --cli claude only');
      }
      expect(boxes.available).not.toHaveBeenCalled();
    });

    // Its Claude Code would otherwise work on, unseen and with every permission.
    it('removes the box when the session cannot be created', async () => {
      const { deps, tmux, boxes } = makeDeps();
      const { DuplicateSessionError } = await import('../ports/tmux-port');
      tmux.createSession.mockRejectedValue(new DuplicateSessionError('perch-a1b2c3'));
      await expect(spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', box })).rejects.toThrow(
        'duplicate session: perch-a1b2c3; box perch-a1b2c3 removed',
      );
      expect(boxes.remove).toHaveBeenCalledWith('perch-a1b2c3');
      expect(tmux.createSession).toHaveBeenCalledTimes(1);
    });

    it('removes the box when the session dies on launch', async () => {
      const { deps, tmux, boxes } = makeDeps();
      tmux.hasSession.mockResolvedValue(false);
      await expect(spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', box })).rejects.toThrow(
        /^workspace perch-a1b2c3 died on launch.*; box perch-a1b2c3 removed$/,
      );
      expect(boxes.remove).toHaveBeenCalledWith('perch-a1b2c3');
    });

    it('leaves the box to its session when only the title failed', async () => {
      const { deps, tmux, boxes } = makeDeps();
      tmux.setPaneTitle.mockRejectedValue(new Error('no pane'));
      await expect(spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', title: 'T', box })).rejects.toThrow('no pane');
      expect(boxes.remove).not.toHaveBeenCalled();
    });

    it('says how to remove the box when removing it fails too', async () => {
      const { deps, tmux, boxes } = makeDeps();
      tmux.createSession.mockRejectedValue(new Error('tmux gone'));
      boxes.remove.mockRejectedValue(new Error('ssh failed'));
      await expect(spawnWorkspace(deps, { projectPath: '/w/proj', brief: 'b', box })).rejects.toThrow(
        'tmux gone; removing box perch-a1b2c3 also failed: ssh failed (remove it with pnpm box rm perch-a1b2c3)',
      );
    });
  });
});

describe('boxAttachLoop', () => {
  it('re-runs the quoted attach command under the proxy forever, so a dropped ssh never ends the pane', () => {
    expect(boxAttachLoop(['/n de/node', '/p.js'], ['ssh', '-t', "sudo 'docker' exec", "it's"])).toBe(
      String.raw`while :; do '/n de/node' '/p.js' 'ssh' '-t' 'sudo '\''docker'\'' exec' 'it'\''s'; sleep 2; done`,
    );
  });
});
