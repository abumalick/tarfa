import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGrantRequests, type BoxGrantsPort } from './box-grant-requests';

describe('BoxGrantRequests', () => {
  let told: { session: string; box: string; text: string }[];
  let given: { box: string; grant: string; minutes: number }[];
  let changes: number;
  let ids: number;
  let offers: ReturnType<BoxGrantsPort['offers']> | 'broken';
  let giveFails: boolean;

  const make = () =>
    new BoxGrantRequests({
      grants: {
        offers: () => {
          if (offers === 'broken') throw new Error('/home/user/.config/tarfa-box/roles/web-dev/role.json: bad');
          return offers;
        },
        give: async (box, grant, minutes) => {
          if (giveFails) throw new Error('disk full');
          given.push({ box, grant, minutes });
          return new Date(Date.parse('2026-12-25T10:00:00Z') + minutes * 60_000);
        },
      },
      now: () => new Date('2026-12-25T10:00:00Z'),
      newId: () => `g${++ids}`,
      onChange: () => changes++,
      tell: async (session, box, text) => {
        told.push({ session, box, text });
      },
      lapseMs: 60_000,
    });

  beforeEach(() => {
    vi.useFakeTimers();
    told = [];
    given = [];
    changes = 0;
    ids = 0;
    giveFails = false;
    offers = { role: 'web-dev', grants: { 'prod-read': { label: 'Read the production database', maxMinutes: 60 } } };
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
    expect(requests.list()).toEqual([]);
    expect(await requests.decide('g1', true)).toEqual({ ok: false, error: 'that request is no longer waiting' });
    expect(given).toHaveLength(1);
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

  it('lets a request nobody decides lapse, and tells the box', async () => {
    const requests = make();
    requests.ask('acme-3', 'acme-3', { grant: 'prod-read', reason: 'x' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requests.list()).toEqual([]);
    expect(told[0]!.text).toContain('lapsed');
    expect(await requests.decide('g1', true)).toEqual({ ok: false, error: 'that request is no longer waiting' });
    expect(given).toEqual([]);
  });

  it('drops the requests of workspaces that are gone', () => {
    const requests = make();
    requests.ask('acme-3', 'acme-3', { grant: 'prod-read', reason: 'x' });
    requests.ask('acme-4', 'acme-4', { grant: 'prod-read', reason: 'y' });
    requests.prune(new Set(['acme-4']));
    expect(requests.list().map((r) => r.workspaceId)).toEqual(['acme-4']);
  });
});
