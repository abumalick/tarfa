import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { FileStatusStore } from './file-status-store';

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'perch-status-'));
  file = join(dir, 'nested', 'status.json');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('FileStatusStore', () => {
  it('returns undefined for any id when the file is missing', () => {
    const store = new FileStatusStore(file);
    expect(store.get('perch-foo')).toBeUndefined();
  });

  it('persists a set value across instances and creates the directory', () => {
    const store = new FileStatusStore(file);
    store.set('perch-foo', 'blocked');
    const reloaded = new FileStatusStore(file);
    expect(reloaded.get('perch-foo')).toBe('blocked');
  });

  it('loads pre-existing valid entries', async () => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ 'perch-a': 'review', 'perch-b': 'working' }), 'utf8');
    const store = new FileStatusStore(file);
    expect(store.get('perch-a')).toBe('review');
    expect(store.get('perch-b')).toBe('working');
  });

  it('starts empty on a corrupt file without throwing', async () => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, '{ not json', 'utf8');
    const store = new FileStatusStore(file);
    expect(store.get('perch-a')).toBeUndefined();
  });

  it('drops entries with an unknown status string', async () => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ 'perch-a': 'busy', 'perch-b': 'review' }), 'utf8');
    const store = new FileStatusStore(file);
    expect(store.get('perch-a')).toBeUndefined();
    expect(store.get('perch-b')).toBe('review');
  });

  it('reads a retired status as needs-feedback, keeping the rest of the entry', async () => {
    await mkdir(dirname(file), { recursive: true });
    const stage = { name: 'In progress', kind: 'active', since: 1 };
    const rest = { changedAt: 7, urgent: true, claudeSessionId: 's1', stage };
    await writeFile(file, JSON.stringify({ a: { status: 'idle', ...rest }, b: { status: 'needs-hands', ...rest }, c: 'idle' }), 'utf8');
    const store = new FileStatusStore(file);
    expect(['a', 'b', 'c'].map((id) => store.get(id))).toEqual(Array(3).fill('needs-feedback'));
    for (const id of ['a', 'b']) {
      expect([store.getChangedAt(id), store.getUrgent(id), store.getClaudeSessionId(id), store.getStage(id)]).toEqual([7, true, 's1', stage]);
    }
  });

  it('does not broadcast on a no-op set', () => {
    const store = new FileStatusStore(file);
    store.set('perch-a', 'working');
    let calls = 0;
    store.onChange(() => {
      calls++;
    });
    store.set('perch-a', 'working');
    expect(calls).toBe(0);
  });

  it('fires onChange with id and status on a real change', () => {
    const store = new FileStatusStore(file);
    const events: Array<[string, string]> = [];
    store.onChange((id, status) => events.push([id, status]));
    store.set('perch-a', 'finished');
    expect(events).toEqual([['perch-a', 'finished']]);
  });

  it('stamps and persists the change time from the clock, across instances', () => {
    let now = 1000;
    const store = new FileStatusStore(file, () => now);
    store.set('perch-a', 'working');
    expect(store.getChangedAt('perch-a')).toBe(1000);
    now = 2000;
    store.set('perch-a', 'working'); // no-op keeps the original stamp
    expect(store.getChangedAt('perch-a')).toBe(1000);

    const reloaded = new FileStatusStore(file, () => 9999);
    expect(reloaded.get('perch-a')).toBe('working');
    expect(reloaded.getChangedAt('perch-a')).toBe(1000);
  });

  it('migrates the legacy string format, preserving status with no change time', async () => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ 'perch-a': 'review' }), 'utf8');
    const store = new FileStatusStore(file);
    expect(store.get('perch-a')).toBe('review');
    expect(store.getChangedAt('perch-a')).toBeUndefined();
  });

  it('defaults urgent to false and persists it across instances', () => {
    const store = new FileStatusStore(file);
    expect(store.getUrgent('perch-a')).toBe(false);
    store.setUrgent('perch-a', true);
    const reloaded = new FileStatusStore(file);
    expect(reloaded.getUrgent('perch-a')).toBe(true);
  });

  it('preserves urgent across a status change', () => {
    const store = new FileStatusStore(file);
    store.setUrgent('perch-a', true);
    store.set('perch-a', 'working');
    expect(store.getUrgent('perch-a')).toBe(true);
    const reloaded = new FileStatusStore(file);
    expect(reloaded.get('perch-a')).toBe('working');
    expect(reloaded.getUrgent('perch-a')).toBe(true);
  });

  it('does not re-stamp changedAt when pinning urgent', () => {
    let now = 1000;
    const store = new FileStatusStore(file, () => now);
    store.set('perch-a', 'working');
    now = 5000;
    store.setUrgent('perch-a', true);
    expect(store.getChangedAt('perch-a')).toBe(1000);
  });

  it('fires onChange on a real urgent change and stays silent on a no-op', () => {
    const store = new FileStatusStore(file);
    const events: Array<[string, string]> = [];
    store.onChange((id, status) => events.push([id, status]));
    store.setUrgent('perch-a', false); // no-op from default
    store.setUrgent('perch-a', true);
    store.setUrgent('perch-a', true); // no-op
    expect(events).toEqual([['perch-a', 'needs-feedback']]);
  });

  it('loads urgent from a pre-existing object entry; legacy string reads as not urgent', async () => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({ 'perch-a': { status: 'working', urgent: true }, 'perch-b': 'review' }),
      'utf8',
    );
    const store = new FileStatusStore(file);
    expect(store.getUrgent('perch-a')).toBe(true);
    expect(store.getUrgent('perch-b')).toBe(false);
  });

  it('holds one lead at most, across a reload, telling of both rows a switch changes', () => {
    const store = new FileStatusStore(file);
    store.set('perch-a', 'working');
    store.setLead('perch-a', true);
    const events: string[] = [];
    store.onChange((id) => events.push(id));
    store.setLead('perch-b', true);
    expect(events.sort()).toEqual(['perch-a', 'perch-b']);
    const reloaded = new FileStatusStore(file);
    expect([reloaded.getLead('perch-a'), reloaded.getLead('perch-b')]).toEqual([false, true]);
    expect(reloaded.get('perch-a')).toBe('working');
  });

  it('a status change keeps the lead; a forgotten or pruned id never hands it to a reused one', () => {
    const store = new FileStatusStore(file);
    store.setLead('perch-a', true);
    store.set('perch-a', 'working');
    expect(store.getLead('perch-a')).toBe(true);
    store.forget('perch-a');
    expect(store.getLead('perch-a')).toBe(false);
    store.setLead('perch-b', true);
    store.prune([]);
    expect(new FileStatusStore(file).getLead('perch-b')).toBe(false);
  });

  it('prune drops entries not in the live set and persists', () => {
    const store = new FileStatusStore(file);
    store.set('perch-a', 'review');
    store.set('perch-b', 'blocked');
    store.prune(['perch-a']);
    expect(store.get('perch-a')).toBe('review');
    expect(store.get('perch-b')).toBeUndefined();
    const reloaded = new FileStatusStore(file);
    expect(reloaded.get('perch-b')).toBeUndefined();
    expect(reloaded.get('perch-a')).toBe('review');
  });

  it('lists the ids it holds', () => {
    const store = new FileStatusStore(file);
    store.set('perch-a', 'review');
    store.setClaudeSessionId('perch-b', 'sid');
    expect(store.ids().sort()).toEqual(['perch-a', 'perch-b']);
  });

  it('forget drops one entry whole and persists, so a reused id starts fresh', () => {
    const store = new FileStatusStore(file);
    store.set('perch-a', 'parked');
    store.setClaudeSessionId('perch-a', 'sid');
    store.setUrgent('perch-a', true);
    store.set('perch-b', 'blocked');
    store.forget('perch-a');
    const reloaded = new FileStatusStore(file);
    expect(reloaded.ids()).toEqual(['perch-b']);
    expect(reloaded.getClaudeSessionId('perch-a')).toBeUndefined();
    expect(reloaded.getUrgent('perch-a')).toBe(false);
  });

  it('returns undefined for claudeSessionId when never set', () => {
    const store = new FileStatusStore(file);
    expect(store.getClaudeSessionId('perch-a')).toBeUndefined();
  });

  it('persists claudeSessionId across instances', () => {
    const store = new FileStatusStore(file);
    store.setClaudeSessionId('perch-a', 'abc-123');
    const reloaded = new FileStatusStore(file);
    expect(reloaded.getClaudeSessionId('perch-a')).toBe('abc-123');
  });

  it('is idempotent: setting the same claudeSessionId twice keeps the value stable', () => {
    const store = new FileStatusStore(file);
    store.setClaudeSessionId('perch-a', 'abc-123');
    store.setClaudeSessionId('perch-a', 'abc-123');
    expect(store.getClaudeSessionId('perch-a')).toBe('abc-123');
  });

  it('preserves claudeSessionId across a status change and vice versa', () => {
    const store = new FileStatusStore(file);
    store.setClaudeSessionId('perch-a', 'abc-123');
    store.set('perch-a', 'working');
    expect(store.getClaudeSessionId('perch-a')).toBe('abc-123');
    store.setClaudeSessionId('perch-a', 'def-456');
    expect(store.get('perch-a')).toBe('working');
    expect(store.getClaudeSessionId('perch-a')).toBe('def-456');
  });

  it('does not fire onChange for a claudeSessionId update', () => {
    const store = new FileStatusStore(file);
    const events: Array<[string, string]> = [];
    store.onChange((id, status) => events.push([id, status]));
    store.setClaudeSessionId('perch-a', 'abc-123');
    expect(events).toEqual([]);
  });

  it('prune drops claudeSessionId along with the rest of a dead workspace entry', () => {
    const store = new FileStatusStore(file);
    store.setClaudeSessionId('perch-a', 'abc-123');
    store.prune([]);
    expect(store.getClaudeSessionId('perch-a')).toBeUndefined();
  });

  it('migrates a legacy "postponed" entry to "parked" on load', () => {
    const file = join(dir, 'status.json');
    writeFileSync(file, JSON.stringify({ 'perch-a': { status: 'postponed', changedAt: 5 } }), 'utf8');
    const store = new FileStatusStore(file);
    expect(store.get('perch-a')).toBe('parked');
    expect(store.getChangedAt('perch-a')).toBe(5);
  });

  it('migrates a legacy bare-string "postponed" entry', () => {
    const file = join(dir, 'status.json');
    writeFileSync(file, JSON.stringify({ 'perch-b': 'postponed' }), 'utf8');
    expect(new FileStatusStore(file).get('perch-b')).toBe('parked');
  });

  it('keeps the SendMessage mark across instances, without onChange, and prunes it with its entry', () => {
    const store = new FileStatusStore(file);
    const events: string[] = [];
    store.onChange((id) => events.push(id));
    expect(store.getMessagedLast('perch-a')).toBe(false);
    store.set('perch-a', 'working');
    events.length = 0;
    store.setMessagedLast('perch-a', true);
    expect(new FileStatusStore(file).getMessagedLast('perch-a')).toBe(true);
    expect(new FileStatusStore(file).get('perch-a')).toBe('working');
    expect(events).toEqual([]);
    store.setMessagedLast('perch-a', false);
    expect(new FileStatusStore(file).getMessagedLast('perch-a')).toBe(false);
    store.setMessagedLast('perch-a', true);
    store.prune([]);
    expect(new FileStatusStore(file).getMessagedLast('perch-a')).toBe(false);
  });

  it('reads anything but true as no SendMessage mark', async () => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ 'perch-a': { status: 'working', messagedLast: 'yes' } }));
    expect(new FileStatusStore(file).getMessagedLast('perch-a')).toBe(false);
  });

  it('keeps a stage across instances and a status change; same name keeps since, a new name moves it', () => {
    let t = 100;
    const store = new FileStatusStore(file, () => t);
    const events: string[] = [];
    store.onChange((id) => events.push(id));
    store.setStage('perch-a', { name: 'Waiting', kind: 'waiting' });
    expect(events).toEqual(['perch-a']);
    expect(new FileStatusStore(file).getStage('perch-a')).toEqual({ name: 'Waiting', kind: 'waiting', since: 100 });
    t = 200;
    store.setStage('perch-a', { name: 'Waiting', kind: 'waiting' });
    expect(store.getStage('perch-a')?.since).toBe(100);
    store.set('perch-a', 'working');
    expect(new FileStatusStore(file).getStage('perch-a')?.since).toBe(100);
    t = 300;
    store.setStage('perch-a', { name: 'Done', kind: 'done' });
    expect(new FileStatusStore(file).getStage('perch-a')).toEqual({ name: 'Done', kind: 'done', since: 300 });
    expect(store.get('perch-a')).toBe('working');
  });

  it('loads a stored Review stage as Always on, keeping its since', async () => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ 'perch-a': { status: 'working', stage: { name: 'Review', kind: 'waiting', since: 7 } } }));
    expect(new FileStatusStore(file).getStage('perch-a')).toEqual({ name: 'Always on', kind: 'waiting', since: 7 });
  });

  it('forget and prune drop the stage, so a reused id inherits nothing', () => {
    const store = new FileStatusStore(file);
    store.setStage('perch-a', { name: 'Done', kind: 'done' });
    store.forget('perch-a');
    expect(new FileStatusStore(file).getStage('perch-a')).toBeUndefined();
    store.setStage('perch-b', { name: 'Done', kind: 'done' });
    store.prune([]);
    expect(new FileStatusStore(file).getStage('perch-b')).toBeUndefined();
  });

  // Agents up to 0.1.18 held a turn ended on a waiting stage at `working` with this mark.
  it('loads a row the old staged mark held as needing the user, unless its turn ended on something pending', async () => {
    await mkdir(dirname(file), { recursive: true });
    const stage = { name: 'Blocked', kind: 'waiting', since: 1 };
    const held = { status: 'working', stage, stagedLast: true, claudeSessionId: 's1' };
    await writeFile(
      file,
      JSON.stringify({
        'perch-a': held,
        'perch-b': { ...held, messagedLast: true },
        'perch-c': { ...held, messagedLast: true, turnEndedAt: 5 },
        'perch-d': { status: 'working', stage },
        'perch-e': { ...held, status: 'finished' },
        'perch-f': { ...held, turnEndedAt: 5 },
      }),
    );
    const store = new FileStatusStore(file);
    expect(store.ids().map((id) => [id, store.get(id)])).toEqual([
      ['perch-a', 'needs-feedback'],
      ['perch-b', 'needs-feedback'],
      ['perch-c', 'working'],
      ['perch-d', 'working'],
      ['perch-e', 'finished'],
      ['perch-f', 'working'],
    ]);
    expect(store.getStage('perch-a')).toEqual(stage);
    expect(store.getClaudeSessionId('perch-a')).toBe('s1');
  });

  it('loads a legacy entry without a stage and ignores a malformed one', async () => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({ 'perch-a': { status: 'working' }, 'perch-b': { status: 'needs-feedback', stage: { name: 'X', kind: 'nope', since: 1 } } }),
    );
    const store = new FileStatusStore(file);
    expect(store.getStage('perch-a')).toBeUndefined();
    expect(store.getStage('perch-b')).toBeUndefined();
  });

  it('keeps the turn-ended mark across instances, without onChange, until cleared or forgotten', () => {
    const store = new FileStatusStore(file);
    const events: string[] = [];
    store.set('perch-a', 'working');
    store.onChange((id) => events.push(id));
    store.setTurnEnded('perch-a', true);
    expect(new FileStatusStore(file).getTurnEnded('perch-a')).toBe(true);
    expect(events).toEqual([]);
    store.setTurnEnded('perch-a', false);
    expect(new FileStatusStore(file).getTurnEnded('perch-a')).toBe(false);
    store.setTurnEnded('perch-a', true);
    store.forget('perch-a');
    expect(new FileStatusStore(file).getTurnEnded('perch-a')).toBe(false);
  });

  it('keeps when the turn ended across instances, and the first time while the mark stays set', () => {
    let now = 1_000;
    const store = new FileStatusStore(file, () => now);
    store.set('perch-a', 'working');
    expect(store.getTurnEndedAt('perch-a')).toBeUndefined();
    store.setTurnEnded('perch-a', true);
    now = 5_000;
    store.setTurnEnded('perch-a', true);
    expect(new FileStatusStore(file).getTurnEndedAt('perch-a')).toBe(1_000);
    store.setTurnEnded('perch-a', false);
    expect(new FileStatusStore(file).getTurnEndedAt('perch-a')).toBeUndefined();
  });
});
