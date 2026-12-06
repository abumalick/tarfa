// What a box may ask of the Messages API. Anything that makes the API's servers reach out on the
// box's behalf (url or file sources, MCP servers, server tools other than web search, containers)
// would bypass the egress allowlist, and would bring in input the body size does not bound.

export type BodyVerdict =
  | { ok: true; maxTokens: number | undefined; webSearch: boolean }
  | { ok: false; field: string };

const INLINE_SOURCES = new Set(['base64', 'text']);
const JSON_STRING = /"(?:[^"\\]|\\.)*"/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Content blocks are recognised by a string `type`; everything nested inside messages and system
// is walked, so blocks inside tool results, search results or documents are checked too.
function refusedContent(value: unknown, path: string): string | undefined {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const refused = refusedContent(value[i], `${path}[${i}]`);
      if (refused) return refused;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  if (typeof value.type === 'string') {
    if (value.type === 'container_upload') return `${path}.type`;
    if (isRecord(value.source) && !INLINE_SOURCES.has(String(value.source.type))) return `${path}.source.type`;
  }
  for (const [key, child] of Object.entries(value)) {
    const refused = refusedContent(child, `${path}.${key}`);
    if (refused) return refused;
  }
  return undefined;
}

function allowedTool(tool: unknown): 'client' | 'web_search' | undefined {
  if (!isRecord(tool)) return undefined;
  if (tool.type === undefined || tool.type === 'custom') return 'client';
  if (typeof tool.type === 'string' && tool.type.startsWith('web_search_')) return 'web_search';
  return undefined;
}

// A body naming max_tokens twice (possibly under an escaped key) could be read differently
// upstream, so only a single occurrence is trusted.
function singleMaxTokens(text: string, value: unknown): number | undefined {
  let occurrences = 0;
  for (const [literal] of text.matchAll(JSON_STRING)) {
    if (JSON.parse(literal) === 'max_tokens' && ++occurrences > 1) return undefined;
  }
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function inspectBody(body: Buffer): BodyVerdict {
  const text = body.toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, field: 'body' };
  }
  if (!isRecord(parsed)) return { ok: false, field: 'body' };
  for (const field of ['mcp_servers', 'container']) {
    if (parsed[field] !== undefined) return { ok: false, field };
  }
  let webSearch = false;
  if (parsed.tools !== undefined) {
    if (!Array.isArray(parsed.tools)) return { ok: false, field: 'tools' };
    for (let i = 0; i < parsed.tools.length; i++) {
      const kind = allowedTool(parsed.tools[i]);
      if (!kind) return { ok: false, field: `tools[${i}].type` };
      if (kind === 'web_search') webSearch = true;
    }
  }
  const refused = refusedContent(parsed.messages, 'messages') ?? refusedContent(parsed.system, 'system');
  if (refused) return { ok: false, field: refused };
  return { ok: true, maxTokens: singleMaxTokens(text, parsed.max_tokens), webSearch };
}
