import { describe, it, expect } from 'vitest';
import type { WorkspaceStatus } from '@tarfa/contracts';
import {
  ENDED_MAX,
  ENDED_WINDOW_MS,
  listEndedWorkspaces,
  resumeEndedWorkspace,
  type EndedWorkspacesDeps,
} from './ended-workspaces';
import type { WorkspaceLogEntry } from '../ports/workspace-log-port';
import type { ParkedWorkspace } from '../ports/parked-store-port';

const NOW = 100 * ENDED_WINDOW_MS;

const ended = (id: string, extra: Partial<WorkspaceLogEntry> = {}): WorkspaceLogEntry => ({
  id,
  name: `Work ${id}`,
  projectPath: '/home/u/workspace/foo',
  machineId: 'dev',
  createdAt: 1000,
  closedAt: NOW - 60_000,
  reason: 'exited',
  lastStatus: 'working',
  claudeSessionId: `sess-${id}`,
  command: "claude --model 'opus[1m]'",
  ...extra,
});

function harness(opts: {
  log: WorkspaceLogEntry[];
  live?: string[];
  parked?: ParkedWorkspace[];
  transcripts?: string[];
  hidden?: string[];
}) {
  const parked = [...(opts.parked ?? [])];
  const statuses: Record<string, WorkspaceStatus> = {};
  const transcripts = new Set(opts.transcripts ?? opts.log.map((e) => e.claudeSessionId).filter(Boolean));
  const deps: EndedWorkspacesDeps = {
    log: { read: async () => opts.log },
    transcripts: { exists: async (id) => transcripts.has(id) },
    parked: { list: async () => parked, add: async (p) => void parked.push(p) },
    tmux: {
      listSessions: async () =>
        (opts.live ?? []).map((name) => ({ name, startPath: '/x', command: 'claude', createdAt: 1, title: '' })),
    },
    status: { set: (id, s) => void (statuses[id] = s) },
    hiddenFolders: { list: async () => opts.hidden ?? [] },
    clock: { now: () => NOW },
    sessionPrefix: 'perch-',
  };
  return { deps, parked, statuses };
}

const ids = async (deps: EndedWorkspacesDeps) => (await listEndedWorkspaces(deps)).map((w) => w.id);

describe('listEndedWorkspaces', () => {
  it('lists a workspace that exited, as the phone shows it', async () => {
    const h = harness({ log: [ended('perch-a')] });
    expect(await listEndedWorkspaces(h.deps)).toEqual([
      { id: 'perch-a', name: 'Work perch-a', projectPath: '/home/u/workspace/foo', endedAt: NOW - 60_000, resumable: true },
    ]);
  });

  it('keeps an exit exactly 7 days old and drops an older one', async () => {
    const h = harness({
      log: [ended('perch-a', { closedAt: NOW - ENDED_WINDOW_MS }), ended('perch-b', { closedAt: NOW - ENDED_WINDOW_MS - 1 })],
    });
    expect(await ids(h.deps)).toEqual(['perch-a']);
  });

  it('goes by the latest line for an id', async () => {
    const h = harness({
      log: [
        ended('perch-a'),
        ended('perch-a', { reason: 'closed-by-user', closedAt: NOW - 1000 }),
        ended('perch-b', { reason: 'closed-by-user', closedAt: NOW - 5000 }),
        ended('perch-b', { closedAt: NOW - 1000 }),
      ],
    });
    expect(await ids(h.deps)).toEqual(['perch-b']);
  });

  it('leaves out closes', async () => {
    const h = harness({ log: [ended('perch-a', { reason: 'closed-by-user' })] });
    expect(await ids(h.deps)).toEqual([]);
  });

  // One lost with its tmux server comes back parked when it can be resumed (and is left out as
  // parked); one that could not be parked would otherwise be on no list at all.
  it('lists a workspace lost with its server that was not parked', async () => {
    const h = harness({ log: [ended('perch-a', { reason: 'server-lost', claudeSessionId: undefined })] });
    expect(await listEndedWorkspaces(h.deps)).toEqual([expect.objectContaining({ id: 'perch-a', resumable: false })]);
  });

  // Resumed, or the id taken by a new workspace.
  it('leaves out an id that is live or parked again', async () => {
    const h = harness({
      log: [ended('perch-a'), ended('perch-b'), ended('perch-c')],
      live: ['perch-a'],
      parked: [{ id: 'perch-b', name: 'b', projectPath: '/x', command: 'claude', machineId: 'dev', createdAt: 1, parkedAt: 2 }],
    });
    expect(await ids(h.deps)).toEqual(['perch-c']);
  });

  it('leaves out a workspace in a hidden folder', async () => {
    const h = harness({ log: [ended('perch-a', { projectPath: '/home/u/.secret/app' }), ended('perch-b')], hidden: ['.secret'] });
    expect(await ids(h.deps)).toEqual(['perch-b']);
  });

  it(`lists the newest ${ENDED_MAX} first`, async () => {
    const log = Array.from({ length: ENDED_MAX + 5 }, (_, i) => ended(`perch-${i}`, { closedAt: NOW - 100_000 + i }));
    const listed = await ids(harness({ log }).deps);
    expect(listed).toHaveLength(ENDED_MAX);
    expect(listed[0]).toBe(`perch-${ENDED_MAX + 4}`);
  });

  it.each<[string, Partial<WorkspaceLogEntry>, string[] | undefined]>([
    ['no Claude session id', { claudeSessionId: undefined }, undefined],
    ['a Codex workspace', { command: 'codex --yolo' }, undefined],
    ['a boxed workspace', { boxName: 'tarfa-box-1' }, undefined],
    ['a deleted transcript', {}, []],
  ])('cannot resume %s', async (_, extra, transcripts) => {
    const h = harness({ log: [ended('perch-a', extra)], ...(transcripts ? { transcripts } : {}) });
    expect((await listEndedWorkspaces(h.deps))[0]?.resumable).toBe(false);
  });

  it('can resume a line written before the command was recorded', async () => {
    const h = harness({ log: [ended('perch-a', { command: undefined })] });
    expect((await listEndedWorkspaces(h.deps))[0]?.resumable).toBe(true);
  });
});

describe('resumeEndedWorkspace', () => {
  it('parks it with its command and conversation, so opening it resumes', async () => {
    const h = harness({ log: [ended('perch-a')] });
    expect(await resumeEndedWorkspace(h.deps, 'perch-a')).toBe('resumed');
    expect(h.parked).toEqual([
      {
        id: 'perch-a',
        name: 'Work perch-a',
        projectPath: '/home/u/workspace/foo',
        command: "claude --model 'opus[1m]'",
        machineId: 'dev',
        createdAt: 1000,
        parkedAt: NOW,
        claudeSessionId: 'sess-perch-a',
      },
    ]);
    expect(h.statuses['perch-a']).toBe('parked');
  });

  it("keeps a child's orchestrator link", async () => {
    const h = harness({ log: [ended('perch-a', { parent: 'perch-lead' })] });
    await resumeEndedWorkspace(h.deps, 'perch-a');
    expect(h.parked[0]?.parent).toBe('perch-lead');
  });

  it('falls back to plain claude for a line with no command', async () => {
    const h = harness({ log: [ended('perch-a', { command: undefined })] });
    await resumeEndedWorkspace(h.deps, 'perch-a');
    expect(h.parked[0]?.command).toBe('claude');
  });

  it('refuses an id it does not list', async () => {
    const h = harness({ log: [ended('perch-a')], live: ['perch-a'] });
    expect(await resumeEndedWorkspace(h.deps, 'perch-a')).toBe('not-found');
    expect(await resumeEndedWorkspace(h.deps, 'perch-zz')).toBe('not-found');
    expect(h.parked).toEqual([]);
  });

  it('refuses one it cannot resume, and writes nothing', async () => {
    const h = harness({ log: [ended('perch-a', { command: 'codex' })] });
    expect(await resumeEndedWorkspace(h.deps, 'perch-a')).toBe('not-resumable');
    expect(h.parked).toEqual([]);
    expect(h.statuses).toEqual({});
  });
});
