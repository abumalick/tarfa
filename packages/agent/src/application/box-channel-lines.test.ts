import { describe, expect, it } from 'vitest';
import { BoxLineSplitter, BoxRate, MAX_BOX_LINE_BYTES, parseBoxChannelLine } from './box-channel-lines';
import { MAX_REPLY_CHARS } from './last-replies';

function collect() {
  const lines: string[] = [];
  const splitter = new BoxLineSplitter((line) => lines.push(line));
  return { lines, splitter };
}

describe('BoxLineSplitter', () => {
  it('splits on newline across chunks', () => {
    const { lines, splitter } = collect();
    splitter.push(Buffer.from('ab'));
    splitter.push(Buffer.from('c\nde'));
    splitter.push(Buffer.from('f\n\n'));
    expect(lines).toEqual(['abc', 'def', '']);
    expect(splitter.consumed).toBe(9);
  });

  it('discards an over-cap line up to its newline and resumes', () => {
    const { lines, splitter } = collect();
    const chunk = Buffer.from('x'.repeat(100_000));
    const step = Math.ceil(chunk.length / 7);
    for (let i = 0; i < chunk.length; i += step) splitter.push(chunk.subarray(i, i + step));
    expect(splitter.consumed).toBe(0);
    splitter.push(Buffer.from('\nok\n'));
    expect(lines).toEqual(['ok']);
    expect(splitter.consumed).toBe(100_004);
  });

  it('never holds more than the cap', () => {
    const { splitter } = collect();
    for (let i = 0; i < 5; i++) {
      splitter.push(Buffer.from('y'.repeat(40_000)));
      expect((splitter as unknown as { buffer: Buffer }).buffer.length).toBeLessThanOrEqual(MAX_BOX_LINE_BYTES);
    }
  });

  it('keeps a line of exactly the cap', () => {
    const { lines, splitter } = collect();
    splitter.push(Buffer.from('z'.repeat(MAX_BOX_LINE_BYTES) + '\n'));
    expect(lines).toHaveLength(1);
  });

  it('a multi-byte character split across chunks survives', () => {
    const { lines, splitter } = collect();
    const bytes = Buffer.from('é€\n');
    splitter.push(bytes.subarray(0, 1));
    splitter.push(bytes.subarray(1, 3));
    splitter.push(bytes.subarray(3));
    expect(lines).toEqual(['é€']);
  });

  it('reports the offset past a line while handing it over', () => {
    const seen: Array<[string, number]> = [];
    const splitter: BoxLineSplitter = new BoxLineSplitter((line) => seen.push([line, splitter.consumed]));
    splitter.push(Buffer.from('ab\ncde\nf'));
    expect(seen).toEqual([['ab', 3], ['cde', 7]]);
  });

  it('a stream that ends mid-line resumes at that line start', () => {
    const { lines, splitter } = collect();
    splitter.push(Buffer.from('a\nbc'));
    expect(splitter.consumed).toBe(2);
    const again = collect();
    again.splitter.push(Buffer.from('bc\n'));
    expect(lines).toEqual(['a']);
    expect(again.lines).toEqual(['bc']);
  });
});

const hook = (extra: Record<string, unknown>, event: unknown = 'Stop') => JSON.stringify({ k: 'hook', event, claude: extra });

describe('parseBoxChannelLine', () => {
  it('keeps the allowed claude fields and strips identity and paths', () => {
    const parsed = parseBoxChannelLine(
      hook({ tool_name: 'Bash', session_id: 's', transcript_path: '/t', cwd: '/c', prompt: 'secret', background_tasks: [] }),
    );
    expect(parsed).toEqual({ k: 'hook', event: 'Stop', claude: { tool_name: 'Bash', background_tasks: [] } });
  });

  it('gives null for an unknown event, non-JSON, an array or an unknown kind', () => {
    expect(parseBoxChannelLine(hook({}, 'Bogus'))).toBeNull();
    expect(parseBoxChannelLine(hook({}, 7))).toBeNull();
    expect(parseBoxChannelLine('nope')).toBeNull();
    expect(parseBoxChannelLine('[]')).toBeNull();
    expect(parseBoxChannelLine('{"k":"other"}')).toBeNull();
  });

  it('treats a missing or non-object claude as empty', () => {
    expect(parseBoxChannelLine('{"k":"hook","event":"Stop"}')).toEqual({ k: 'hook', event: 'Stop', claude: {} });
    expect(parseBoxChannelLine('{"k":"hook","event":"Stop","claude":[1]}')).toEqual({ k: 'hook', event: 'Stop', claude: {} });
  });

  it('makes the last reply printable and cuts it to MAX_REPLY_CHARS', () => {
    const parsed = parseBoxChannelLine(hook({ last_assistant_message: 'a\u001b[31mb\u0085c' }));
    expect(parsed).toMatchObject({ claude: { last_assistant_message: 'a?[31mb?c' } });
    const long = parseBoxChannelLine(hook({ last_assistant_message: 'x'.repeat(MAX_REPLY_CHARS + 5) }));
    expect((long as unknown as { claude: { last_assistant_message: string } }).claude.last_assistant_message).toHaveLength(MAX_REPLY_CHARS);
  });

  it('drops allowed fields that are not strings where the host reads strings', () => {
    const parsed = parseBoxChannelLine(hook({ tool_name: { a: 1 }, error: 5, source: 'startup\u001b' }));
    expect(parsed).toEqual({ k: 'hook', event: 'Stop', claude: { source: 'startup?' } });
  });

  const id = '0123456789abcdef';
  const send = (o: Record<string, unknown>) => JSON.stringify({ k: 'send', id, to: 'acme-1', body: 'hi', ...o });

  it('parses a grant request, its reason capped and made printable', () => {
    const grant = (o: Record<string, unknown>) => JSON.stringify({ k: 'grant', id, grant: 'prod-read', reason: 'check a row', ...o });
    expect(parseBoxChannelLine(grant({}))).toEqual({ k: 'grant', id, grant: 'prod-read', reason: 'check a row' });
    expect(parseBoxChannelLine(grant({ minutes: 15 }))).toEqual({ k: 'grant', id, grant: 'prod-read', minutes: 15, reason: 'check a row' });
    const long = parseBoxChannelLine(grant({ reason: 'x\u001b[2J'.repeat(400) }));
    expect(long).toMatchObject({ k: 'grant' });
    expect((long as { reason: string }).reason.length).toBeLessThanOrEqual(500);
    expect((long as { reason: string }).reason).not.toContain('\u001b');
    expect((parseBoxChannelLine(grant({ reason: 'ok \u202e reversed' })) as { reason: string }).reason).toBe('ok ? reversed');
    expect(parseBoxChannelLine(grant({ id: 'x' }))).toBeNull();
    for (const bad of [{ grant: '../x' }, { grant: 5 }, { minutes: 0 }, { minutes: 1.5 }, { minutes: 1441 }, { minutes: '5' }, { reason: '  ' }, { reason: 7 }]) {
      expect(parseBoxChannelLine(grant(bad)), JSON.stringify(bad)).toMatchObject({ k: 'bad-send', id });
    }
  });

  it('parses a valid send', () => {
    expect(parseBoxChannelLine(send({}))).toEqual({ k: 'send', id, to: 'acme-1', body: 'hi' });
  });

  it('gives null for a send without a valid id', () => {
    expect(parseBoxChannelLine(send({ id: 'XYZ' }))).toBeNull();
    expect(parseBoxChannelLine(send({ id: 5 }))).toBeNull();
  });

  it('answers a bad destination or body with bad-send', () => {
    expect(parseBoxChannelLine(send({ to: '../x' }))).toMatchObject({ k: 'bad-send', id });
    expect(parseBoxChannelLine(send({ to: 5 }))).toMatchObject({ k: 'bad-send', id });
    expect(parseBoxChannelLine(send({ body: '' }))).toMatchObject({ k: 'bad-send', id });
    expect(parseBoxChannelLine(send({ body: 'x'.repeat(16_385) }))).toMatchObject({ k: 'bad-send', id });
    expect(parseBoxChannelLine(send({ body: 'é'.repeat(8_193) }))).toMatchObject({ k: 'bad-send', id });
    expect(parseBoxChannelLine(send({ body: 'x'.repeat(16_384) }))).toMatchObject({ k: 'send' });
  });

  it('parses start with an integer offset only', () => {
    expect(parseBoxChannelLine('{"k":"start","offset":12}')).toEqual({ k: 'start', offset: 12 });
    expect(parseBoxChannelLine('{"k":"start","offset":0}')).toEqual({ k: 'start', offset: 0 });
    expect(parseBoxChannelLine('{"k":"start","offset":-1}')).toBeNull();
    expect(parseBoxChannelLine('{"k":"start","offset":1.5}')).toBeNull();
    expect(parseBoxChannelLine('{"k":"start","offset":1e300}')).toBeNull();
    expect(parseBoxChannelLine('{"k":"start","offset":"3"}')).toBeNull();
  });
});

describe('BoxRate', () => {
  it('allows 20 then refuses within one window, and allows again after it', () => {
    let now = 1000;
    const rate = new BoxRate(20, 1000, () => now);
    for (let i = 0; i < 20; i++) expect(rate.take()).toBe(true);
    expect(rate.take()).toBe(false);
    now += 999;
    expect(rate.take()).toBe(false);
    now += 1;
    expect(rate.take()).toBe(true);
  });
});
