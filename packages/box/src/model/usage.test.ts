import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileUsageStore, TokenCounter, tokensFromResponse } from './usage';

function sse(events: Array<[string, unknown]>): string {
  return events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join('');
}

const STREAM = sse([
  ['message_start', { type: 'message_start', message: { id: 'm', usage: { input_tokens: 10, output_tokens: 1 } } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi "usage"' } }],
  ['ping', { type: 'ping' }],
  ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } }],
  ['message_stop', { type: 'message_stop' }],
]);

describe('TokenCounter buffer cap', () => {
  it('stops buffering a JSON body past the cap and reports no final usage', () => {
    const counter = new TokenCounter('application/json', 100);
    counter.push(Buffer.from(`{"usage":{"input_tokens":10,"output_tokens":5},"pad":"${'x'.repeat(200)}"}`));
    expect(counter.result()).toEqual({ total: 0, input: 0, final: false });
  });

  it('counts a JSON body that stays under the cap', () => {
    const counter = new TokenCounter('application/json', 100);
    counter.push(Buffer.from('{"usage":{"input_tokens":10,'));
    counter.push(Buffer.from('"output_tokens":5}}'));
    expect(counter.result()).toEqual({ total: 15, input: 10, final: true });
  });

  it('keeps what an SSE stream counted before a line past the cap, and reads nothing after it', () => {
    const counter = new TokenCounter('text/event-stream', 100);
    counter.push(Buffer.from(sse([['message_start', { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } }]])));
    counter.push(Buffer.from(`data: ${'x'.repeat(60)}`));
    counter.push(Buffer.from('x'.repeat(60)));
    counter.push(Buffer.from(`\n\n${sse([['message_delta', { type: 'message_delta', usage: { output_tokens: 7 } }]])}`));
    expect(counter.result()).toEqual({ total: 11, input: 10, final: false });
  });

  it('caps by bytes, not characters', () => {
    const counter = new TokenCounter('application/json', 100);
    counter.push(Buffer.from(`{"usage":{"input_tokens":1,"output_tokens":1},"pad":"${'é'.repeat(30)}"}`));
    expect(counter.result().final).toBe(false);
  });
});

describe('tokensFromResponse', () => {
  it('sums input and output tokens of a JSON body', () => {
    expect(tokensFromResponse('application/json', '{"usage":{"input_tokens":10,"output_tokens":5}}')).toBe(15);
  });

  it('counts cache tokens too', () => {
    const body = JSON.stringify({
      usage: { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 30, cache_read_input_tokens: 400 },
    });
    expect(tokensFromResponse('application/json; charset=utf-8', body)).toBe(433);
  });

  it('sums the final usage of an SSE stream: message_start input plus message_delta output', () => {
    expect(tokensFromResponse('text/event-stream', STREAM)).toBe(17);
  });

  it('takes cache tokens from message_start and lets message_delta update any field', () => {
    const body = sse([
      [
        'message_start',
        {
          type: 'message_start',
          message: { usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 100 } },
        },
      ],
      ['message_delta', { type: 'message_delta', usage: { input_tokens: 6, output_tokens: 9 } }],
    ]);
    expect(tokensFromResponse('text/event-stream', body)).toBe(115);
  });

  it('gives 0 for a body without usage, a malformed body, or another content type', () => {
    expect(tokensFromResponse('application/json', '{"data":[]}')).toBe(0);
    expect(tokensFromResponse('application/json', '{not json')).toBe(0);
    expect(tokensFromResponse('text/plain', '{"usage":{"input_tokens":10}}')).toBe(0);
    expect(tokensFromResponse('application/json', '{"usage":{"input_tokens":"10","output_tokens":-3}}')).toBe(0);
  });
});

describe('TokenCounter', () => {
  it('counts an SSE stream split at arbitrary byte boundaries, including inside a multi-byte character', () => {
    const bytes = Buffer.from(STREAM.replace('hi', 'héllo €'));
    for (const size of [1, 3, 7, 64]) {
      const counter = new TokenCounter('text/event-stream');
      for (let i = 0; i < bytes.length; i += size) counter.push(bytes.subarray(i, i + size));
      expect(counter.total(), `chunk size ${size}`).toBe(17);
    }
  });

  it('counts CRLF-delimited SSE', () => {
    const counter = new TokenCounter('text/event-stream');
    counter.push(Buffer.from(STREAM.replaceAll('\n', '\r\n')));
    expect(counter.total()).toBe(17);
  });

  it('reports whether a final usage was seen, and the input tokens seen so far', () => {
    const dropped = new TokenCounter('text/event-stream');
    dropped.push(Buffer.from(STREAM.slice(0, STREAM.indexOf('event: message_delta'))));
    expect(dropped.result()).toEqual({ total: 11, input: 10, final: false });

    const complete = new TokenCounter('text/event-stream');
    complete.push(Buffer.from(STREAM));
    expect(complete.result()).toEqual({ total: 17, input: 10, final: true });

    const json = new TokenCounter('application/json');
    json.push(Buffer.from('{"usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":2}}'));
    expect(json.result()).toEqual({ total: 17, input: 12, final: true });

    const cut = new TokenCounter('application/json');
    cut.push(Buffer.from('{"usage":{"input_tokens":10,'));
    expect(cut.result()).toEqual({ total: 0, input: 0, final: false });
  });

  it('counts a JSON body pushed in pieces', () => {
    const counter = new TokenCounter('application/json');
    counter.push(Buffer.from('{"usage":{"input_'));
    counter.push(Buffer.from('tokens":10,"output_tokens":5}}'));
    expect(counter.total()).toBe(15);
  });
});

describe('FileUsageStore', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tarfa-box-usage-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads 0 when the file does not exist yet', async () => {
    const store = new FileUsageStore(join(dir, 'nested', 'usage.json'));
    expect(await store.total('2026-12-06')).toBe(0);
  });

  it('adds per day and persists across instances, creating the parent directory', async () => {
    const path = join(dir, 'nested', 'usage.json');
    const store = new FileUsageStore(path);
    await store.add('2026-12-06', 10);
    await store.add('2026-12-06', 5);
    await store.add('2026-12-07', 1);
    expect(await new FileUsageStore(path).total('2026-12-06')).toBe(15);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ '2026-12-06': 15, '2026-12-07': 1 });
  });

  it('does not lose concurrent adds', async () => {
    const store = new FileUsageStore(join(dir, 'usage.json'));
    await Promise.all(Array.from({ length: 20 }, () => store.add('2026-12-06', 1)));
    expect(await store.total('2026-12-06')).toBe(20);
  });

  it('writes through a temporary file and leaves none behind', async () => {
    const store = new FileUsageStore(join(dir, 'usage.json'));
    await store.add('2026-12-06', 3);
    expect(await readdir(dir)).toEqual(['usage.json']);
  });

  it('keeps only the latest 31 days', async () => {
    const path = join(dir, 'usage.json');
    const store = new FileUsageStore(path);
    for (let day = 1; day <= 40; day++) {
      await store.add(new Date(Date.UTC(2026, 10, day)).toISOString().slice(0, 10), day);
    }
    const kept = Object.keys(JSON.parse(await readFile(path, 'utf8'))).sort();
    expect(kept).toHaveLength(31);
    expect(kept[0]).toBe('2026-11-10');
    expect(kept.at(-1)).toBe('2026-12-10');
  });

  it('throws on a malformed file instead of treating it as empty', async () => {
    const path = join(dir, 'usage.json');
    await writeFile(path, '{oops');
    await expect(new FileUsageStore(path).total('2026-12-06')).rejects.toThrow(/usage\.json/);
  });
});
