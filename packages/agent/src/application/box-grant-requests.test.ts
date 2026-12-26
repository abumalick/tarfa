import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGrantRequests, type BoxGrantsPort, type GrantRequestRecord, type GrantRun } from './box-grant-requests';

describe('BoxGrantRequests', () => {
  let told: { session: string; box: string; text: string }[];
  let given: { box: string; grant: string; minutes: number }[];
  let changes: number;
  let ids: number;
  let offers: ReturnType<BoxGrantsPort['offers']> | 'broken';
  let giveFails: boolean;
  let log: { box: string; record: GrantRequestRecord }[];
  let runs: Record<string, GrantRun[]>;
  let offersOf: string[];
  let now: Date;

  const make = () =>
    new BoxGrantRequests({
      grants: {
        offers: (box) => {
          offersOf.push(box);
          if (offers === 'broken') throw new Error('/home/user/.config/tarfa-box/roles/web-dev/role.json: bad');
          return offers;
        },
        give: async (box, grant, minutes) => {
          if (giveFails) throw new Error('disk full');
          given.push({ box, grant, minutes });
          return new Date(now.getTime() + minutes * 60_000);
        },
        runs: (box) => runs[box] ?? [],
      },
      log: {
        append: (box, record) => {
          log.push({ box, record });
        },
        read: () => log,
      },
      now: () => now,
      newId: () => `g${++ids}`,
      onChange: () => changes++,
      tell: async (session, box, text) => {
        told.push({ session, box, text });
      },
    });

  beforeEach(() => {
    vi.useFakeTimers();
    told = [];
    given = [];
    changes = 0;
    ids = 0;
    giveFails = false;
    log = [];
    runs = {};
    offersOf = [];
    now = new Date('2026-12-25T10:00:00Z');
    offers = { role: 'web-dev', grants: { 'prod-read': { label: 'Read the production database', maxMinutes: 60, use: 'ssh reader@db.example.com sql <args>' } } };
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('holds a request for the phone, with what the host knows and the box reason', () => {
    const requests = make();
    expect(requests.ask('acme-3', 'acme-3', { grant: 'prod-read', reason: 'check one invoice row' })).toMatch(/^asked: /);
    expect(requests.list()).toEqual([
      { id: 'g1', workspaceId: 'acme-3', role: 'web-dev', grant: 'prod-read', label: 'Read the production database', minutes: 60, reason: 'check one invoice row', askedAt: '2026-12-25T10:00:00.000Z' },
    ]);
    expect(changes).toBe(1);
  });

  it.each([
    [{ grant: 'other', reason: 'x' }, 'offers no grant "other"; it offers prod-read'],
    [{ grant: 'prod-read', minutes: 61, reason: 'x' }, 'at most 60 minutes'],
  ])('refuses %j', (req, error) => {
    const requests = make();
    expect(requests.ask('acme-3', 'acme-3', req)).toContain(error);
    expect(requests.list()).toEqual([]);
  });

  it('refuses a box without a role, and names no host path when the role is broken', () => {
    offers = { grants: {} };
    expect(make().ask('acme-3', 'acme-3', { grant: 'prod-read', reason: 'x' })).toBe('refused: this box was made with no role, so it has no grants');
    offers = 'broken';
    expect(make().ask('acme-3', 'acme-3', { grant: 'prod-read', reason: 'x' })).toBe('refused: the role of this box is unreadable on the host');
  });

  it('takes one request at a time per box', () => {
    const requests = make();
    requests.ask('acme-3', 'acme-3', { grant: 'prod-read', reason: 'x' });
    expect(requests.ask('acme-3', 'acme-3', { grant: 'prod-read', reason: 'again' })).toContain('already waiting');
    expect(requests.ask('acme-4', 'acme-4', { grant: 'prod-read', reason: 'y' })).toMatch(/^asked: /);
    expect(requests.list()).toHaveLength(2);
  });

  it('gives the grant for the minutes asked on approval, and tells the box', async () => {
    const requests = make();
    requests.ask('acme-3', 'box-a', { grant: 'prod-read', minutes: 15, reason: 'x' });
    expect(await requests.decide('g1', true)).toEqual({ ok: true });
    expect(given).toEqual([{ box: 'box-a', grant: 'prod-read', minutes: 15 }]);
    expect(told).toEqual([{ session: 'acme-3', box: 'box-a', text: expect.stringContaining('approved until 2026-12-25T10:15:00.000Z') }]);
    expect(told[0]!.text).toContain('run it as: ssh reader@db.example.com sql <args>');
    expect(told[0]!.text).not.toContain('again');
    expect(new Set(offersOf)).toEqual(new Set(['box-a']));
    expect(requests.list()).toEqual([]);
    expect(await requests.decide('g1', true)).toEqual({ ok: false, error: 'that request is no longer waiting' });
    expect(given).toHaveLength(1);
  });

  it('answers a request for a grant the box already holds with how to run it, and asks nothing', () => {
    offers = { role: 'web-dev', grants: { 'prod-read': { label: 'Read the production database', maxMinutes: 60, use: 'ssh reader@db.example.com sql <args>', until: '2026-12-25T10:30:00.000Z' } } };
    const requests = make();
    const answer = requests.ask('acme-3', 'box-a', { grant: 'prod-read', reason: 'x' });
    expect(answer).toBe('asked: run it as: ssh reader@db.example.com sql <args> (already yours until 2026-12-25T10:30:00.000Z; nothing was asked)');
    expect(requests.list()).toEqual([]);
    expect(log).toEqual([]);
    expect(changes).toBe(0);
  });

  it('acts on one of two decisions that arrive together', async () => {
    const requests = make();
    requests.ask('acme-3', 'acme-3', { grant: 'prod-read', reason: 'x' });
    const outcomes = await Promise.all([requests.decide('g1', true), requests.decide('g1', false)]);
    expect(outcomes).toEqual([{ ok: true }, { ok: false, error: 'that request is no longer waiting' }]);
    expect(given).toHaveLength(1);
    expect(told).toHaveLength(1);
  });

  it('names the request in what it tells the box, so a repeated outcome is not taken for a duplicate', async () => {
    const requests = make();
    requests.ask('acme-3', 'acme-3', { grant: 'prod-read', reason: 'x' });
    await requests.decide('g1', false);
    requests.ask('acme-3', 'acme-3', { grant: 'prod-read', reason: 'x' });
    await requests.decide('g2', false);
    expect(told[0]!.text).not.toBe(told[1]!.text);
  });

  it('keys the one waiting request on the workspace', () => {
    const requests = make();
    requests.ask('acme-3', 'box-a', { grant: 'prod-read', reason: 'x' });
    expect(requests.ask('acme-3', 'box-b', { grant: 'prod-read', reason: 'y' })).toContain('already waiting');
  });

  it('gives nothing on denial, and tells the box', async () => {
    const requests = make();
    requests.ask('acme-3', 'acme-3', { grant: 'prod-read', reason: 'x' });
    expect(await requests.decide('g1', false)).toEqual({ ok: true });
    expect(given).toEqual([]);
    expect(told[0]!.text).toContain('denied');
  });

  it('says so when the host cannot give an approved grant', async () => {
    giveFails = true;
    const requests = make();
    requests.ask('acme-3', 'acme-3', { grant: 'prod-read', reason: 'x' });
    expect(await requests.decide('g1', true)).toEqual({ ok: false, error: 'the host could not give the grant' });
    expect(told[0]!.text).toContain('could not give it');
  });

  it('waits for a decision however long it takes', async () => {
    const requests = make();
    requests.ask('acme-3', 'acme-3', { grant: 'prod-read', reason: 'x' });
    await vi.advanceTimersByTimeAsync(3 * 24 * 60 * 60_000);
    expect(requests.list()).toHaveLength(1);
    expect(told).toEqual([]);
    expect(await requests.decide('g1', true)).toEqual({ ok: true });
  });

  it('keeps a waiting request across a restart of the agent, and forgets a decided one', async () => {
    const first = make();
    first.ask('acme-3', 'box-a', { grant: 'prod-read', reason: 'x' });
    first.ask('acme-4', 'box-b', { grant: 'prod-read', reason: 'y' });
    await first.decide('g2', false);
    const second = make();
    expect(second.list().map((r) => r.id)).toEqual(['g1']);
    expect(await second.decide('g1', true)).toEqual({ ok: true });
    expect(given).toEqual([{ box: 'box-a', grant: 'prod-read', minutes: 60 }]);
    expect(make().list()).toEqual([]);
  });

  it("gives a workspace's history: each request and its outcome, and the commands run under a grant", async () => {
    const requests = make();
    requests.ask('acme-3', 'box-a', { grant: 'prod-read', minutes: 15, reason: 'check a row' });
    now = new Date('2026-12-25T10:05:00Z');
    await requests.decide('g1', true);
    requests.ask('acme-3', 'box-a', { grant: 'prod-read', reason: 'again' });
    requests.ask('acme-4', 'box-b', { grant: 'prod-read', reason: 'other workspace' });
    runs['box-a'] = [
      { at: '2026-12-25T09:00:00.000Z', grant: 'prod-read', command: ['sql'], code: 0 },
      { at: '2026-12-25T10:06:00.000Z', grant: 'prod-read', command: ['sql'], stdin: 'select 1', code: 0 },
    ];
    expect(requests.history('acme-3')).toEqual([
      expect.objectContaining({ kind: 'request', id: 'g1', reason: 'check a row', outcome: 'approved', decidedAt: '2026-12-25T10:05:00.000Z', until: '2026-12-25T10:20:00.000Z' }),
      expect.objectContaining({ kind: 'request', id: 'g2', reason: 'again', outcome: 'waiting', askedAt: '2026-12-25T10:05:00.000Z' }),
      { kind: 'run', at: '2026-12-25T10:06:00.000Z', grant: 'prod-read', command: ['sql'], stdin: 'select 1', code: 0 },
    ]);
    expect(requests.history('acme-9')).toEqual([]);
  });

  it('records a denial, a failure and a drop', async () => {
    const requests = make();
    requests.ask('acme-3', 'box-a', { grant: 'prod-read', reason: 'x' });
    await requests.decide('g1', false);
    giveFails = true;
    requests.ask('acme-3', 'box-a', { grant: 'prod-read', reason: 'x' });
    await requests.decide('g2', true);
    requests.ask('acme-3', 'box-a', { grant: 'prod-read', reason: 'x' });
    requests.prune(new Set());
    expect(log.flatMap(({ record }) => (record.event === 'decided' ? [record.outcome] : []))).toEqual(['denied', 'failed', 'dropped']);
    expect(requests.list()).toEqual([]);
  });

  it('starts a new workspace that reuses a closed one\'s name with an empty history, even across a restart', async () => {
    const first = make();
    first.ask('acme-3', 'acme-3', { grant: 'prod-read', reason: 'old task' });
    await first.decide('g1', true);
    runs['acme-3'] = [{ at: '2026-12-25T10:01:00.000Z', grant: 'prod-read', command: ['sql'], code: 0 }];
    first.prune(new Set(['acme-3']));
    expect(first.history('acme-3')).toHaveLength(2);
    first.prune(new Set());
    expect(first.history('acme-3')).toEqual([]);
    expect(make().history('acme-3')).toEqual([]);

    now = new Date('2026-12-26T09:00:00Z');
    const second = make();
    second.prune(new Set(['acme-3']));
    second.ask('acme-3', 'acme-3', { grant: 'prod-read', reason: 'new task' });
    expect(second.history('acme-3').map((e) => e.kind === 'request' && e.reason)).toEqual(['new task']);
    expect(log.filter((l) => l.record.event === 'closed')).toHaveLength(1);
  });

  it('closes, on its first round after a restart, a workspace that went while the agent was down', () => {
    make().ask('acme-3', 'acme-3', { grant: 'prod-read', reason: 'x' });
    make().prune(new Set());
    expect(make().history('acme-3')).toEqual([]);
  });

  it('drops the requests of workspaces that are gone', () => {
    const requests = make();
    requests.ask('acme-3', 'acme-3', { grant: 'prod-read', reason: 'x' });
    requests.ask('acme-4', 'acme-4', { grant: 'prod-read', reason: 'y' });
    requests.prune(new Set(['acme-4']));
    expect(requests.list().map((r) => r.workspaceId)).toEqual(['acme-4']);
  });
});
