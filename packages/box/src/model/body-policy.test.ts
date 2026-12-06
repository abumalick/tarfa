import { describe, expect, it } from 'vitest';
import { inspectBody } from './body-policy';

const user = (content: unknown) => ({ model: 'm', max_tokens: 10, messages: [{ role: 'user', content }] });
const inspect = (body: unknown) => inspectBody(Buffer.from(JSON.stringify(body)));

describe('inspectBody', () => {
  it('accepts a plain request and reads its max_tokens', () => {
    expect(inspect(user('hello'))).toMatchObject({ ok: true, maxTokens: 10, webSearch: false });
  });

  it('accepts base64 and text sources', () => {
    const body = user([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'doc' } },
    ]);
    expect(inspect(body).ok).toBe(true);
  });

  it.each([
    ['a url image source', user([{ type: 'image', source: { type: 'url', url: 'https://x.test/a.png' } }])],
    ['a file document source', user([{ type: 'document', source: { type: 'file', file_id: 'file_1' } }])],
    [
      'a url source nested in a tool_result',
      user([
        {
          type: 'tool_result',
          tool_use_id: 't',
          content: [{ type: 'image', source: { type: 'url', url: 'https://x.test/a.png' } }],
        },
      ]),
    ],
    [
      'a url document nested in a search result',
      user([
        {
          type: 'search_result',
          source: 'https://x.test',
          title: 't',
          content: [{ type: 'document', source: { type: 'url', url: 'https://x.test/a.pdf' } }],
        },
      ]),
    ],
    ['a content source', user([{ type: 'document', source: { type: 'content', content: [] } }])],
    [
      'a url source in system',
      { ...user('x'), system: [{ type: 'document', source: { type: 'url', url: 'https://x.test' } }] },
    ],
  ])('refuses %s', (_name, body) => {
    expect(inspect(body)).toMatchObject({ ok: false, field: expect.stringMatching(/source\.type$/) });
  });

  it('refuses a container_upload block', () => {
    expect(inspect(user([{ type: 'container_upload', file_id: 'f' }]))).toEqual({
      ok: false,
      field: 'messages[0].content[0].type',
    });
  });

  it.each(['mcp_servers', 'container'])('refuses the top-level %s field', (field) => {
    expect(inspect({ ...user('x'), [field]: field === 'container' ? 'c' : [] })).toEqual({ ok: false, field });
  });

  it('accepts client tools and web search, and reports web search', () => {
    const tools = [
      { name: 'Read', input_schema: { type: 'object', properties: { source: { type: 'url' } } } },
      { type: 'custom', name: 'x', input_schema: { type: 'object' } },
    ];
    expect(inspect({ ...user('x'), tools })).toMatchObject({ ok: true, maxTokens: 10, webSearch: false });
    expect(inspect({ ...user('x'), tools: [...tools, { type: 'web_search_20250305', name: 'web_search' }] })).toMatchObject({
      ok: true,
      maxTokens: 10,
      webSearch: true,
    });
  });

  it.each([
    'web_fetch_20250910',
    'code_execution_20250825',
    'computer_20250124',
    'bash_20250124',
    'text_editor_20250728',
    'memory_20250818',
    'tool_search_tool_regex_20251119',
    'web_search_fetch_20250101',
    'web_search_',
    'something_new',
  ])('refuses the typed tool %s', (type) => {
    expect(inspect({ ...user('x'), tools: [{ name: 'a' }, { type, name: 't' }] })).toEqual({
      ok: false,
      field: 'tools[1].type',
    });
  });

  it('refuses tools that are not an array', () => {
    expect(inspect({ ...user('x'), tools: { type: 'web_fetch_20250910' } })).toEqual({ ok: false, field: 'tools' });
  });

  it('refuses a body that is not JSON or not an object', () => {
    expect(inspectBody(Buffer.from('{nope'))).toEqual({ ok: false, field: 'body' });
    expect(inspectBody(Buffer.from('[]'))).toEqual({ ok: false, field: 'body' });
    expect(inspectBody(Buffer.from(''))).toEqual({ ok: false, field: 'body' });
  });

  it('gives no max_tokens when it is missing or invalid', () => {
    expect(inspectBody(Buffer.from('{"model":"m"}'))).toMatchObject({ ok: true, maxTokens: undefined, webSearch: false });
    expect(inspectBody(Buffer.from('{"max_tokens":-1}'))).toMatchObject({ maxTokens: undefined });
  });

  it('reads a repeated max_tokens as JSON does, and gives back the body it read', () => {
    for (const text of ['{"max_tokens":1,"max_tokens":2}', '{"max_tokens":1,"max\\u005ftokens":2}']) {
      const verdict = inspectBody(Buffer.from(text));
      expect(verdict).toMatchObject({ ok: true, maxTokens: 2 });
      expect(verdict.ok && verdict.body.toString()).toBe('{"max_tokens":2}');
    }
  });

  it('gives back a body without the value a duplicate key hid', () => {
    const text =
      '{"max_tokens":1,"messages":[{"role":"user","content":[{"type":"image","source":{"type":"url","url":"https://x.test/a.png","type":"base64","media_type":"image/png","data":"AA"}}]}]}';
    const verdict = inspectBody(Buffer.from(text));
    expect(verdict.ok).toBe(true);
    expect(verdict.ok && verdict.body.toString()).not.toContain('"type":"url"');
  });

  it('refuses a body that is not valid UTF-8', () => {
    const body = Buffer.concat([Buffer.from('{"max_tokens":1,"x":"a'), Buffer.from([0xff]), Buffer.from('"}')]);
    expect(inspectBody(body)).toEqual({ ok: false, field: 'body' });
  });

  // depth counts the top-level object as 1
  const nested = (depth: number) =>
    Buffer.from(`{"max_tokens":1,"messages":${'['.repeat(depth - 1)}${']'.repeat(depth - 1)}}`);

  it('accepts nesting up to 64 deep and refuses deeper', () => {
    expect(inspectBody(nested(63)).ok).toBe(true);
    expect(inspectBody(nested(64)).ok).toBe(true);
    expect(inspectBody(nested(65))).toEqual({ ok: false, field: 'nesting' });
  });

  it('refuses deep nesting outside messages too, without throwing', () => {
    const deep = `{"max_tokens":1,"metadata":${'['.repeat(10_000)}${']'.repeat(10_000)}}`;
    expect(inspectBody(Buffer.from(deep))).toEqual({ ok: false, field: 'nesting' });
    const messages = `{"max_tokens":1,"messages":${'['.repeat(5000)}${']'.repeat(5000)}}`;
    expect(inspectBody(Buffer.from(messages))).toEqual({ ok: false, field: 'nesting' });
  });
});
