import { describe, expect, it } from 'vitest';
import { inspectBody } from './body-policy';

const user = (content: unknown) => ({ model: 'm', max_tokens: 10, messages: [{ role: 'user', content }] });
const inspect = (body: unknown) => inspectBody(Buffer.from(JSON.stringify(body)));

describe('inspectBody', () => {
  it('accepts a plain request and reads its max_tokens', () => {
    expect(inspect(user('hello'))).toEqual({ ok: true, maxTokens: 10, webSearch: false });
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
    expect(inspect({ ...user('x'), tools })).toEqual({ ok: true, maxTokens: 10, webSearch: false });
    expect(inspect({ ...user('x'), tools: [...tools, { type: 'web_search_20250305', name: 'web_search' }] })).toEqual({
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

  it('gives no max_tokens when it is missing, invalid or repeated, even under an escaped key', () => {
    expect(inspectBody(Buffer.from('{"model":"m"}'))).toEqual({ ok: true, maxTokens: undefined, webSearch: false });
    expect(inspectBody(Buffer.from('{"max_tokens":-1}'))).toMatchObject({ maxTokens: undefined });
    expect(inspectBody(Buffer.from('{"max_tokens":1,"max_tokens":2}'))).toMatchObject({ maxTokens: undefined });
    expect(inspectBody(Buffer.from('{"max_tokens":1,"max\\u005ftokens":2}'))).toMatchObject({ maxTokens: undefined });
  });
});
