// What a box may ask of the Messages API. Anything that makes the API's servers reach out on the
// box's behalf (url or file sources, MCP servers, server tools other than web search, containers)
// would bypass the egress allowlist, and would bring in input the body size does not bound.

// On success, `body` is the parsed body serialized again: upstream must read exactly what was
// checked, not raw bytes it could parse differently (duplicate keys, for one).
export type BodyVerdict =
  | { ok: true; body: Buffer; maxTokens: number | undefined; webSearch: boolean }
  | { ok: false; field: string };

const INLINE_SOURCES = new Set(['base64', 'text']);
const MAX_DEPTH = 64;
const WEB_SEARCH_TOOL = /^web_search_\d{8}$/;
const UTF8 = new TextDecoder('utf-8', { fatal: true });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Iterative, so it cannot overflow the stack it protects the recursive walker and JSON.stringify from.
function tooDeep(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const stack: [unknown, number][] = [[value, 1]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop()!;
    if (depth > MAX_DEPTH) return true;
    for (const child of Object.values(node as object)) {
      if (typeof child === 'object' && child !== null) stack.push([child, depth + 1]);
    }
  }
  return false;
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
  if (typeof tool.type === 'string' && WEB_SEARCH_TOOL.test(tool.type)) return 'web_search';
  return undefined;
}

function inspectParsed(parsed: unknown): BodyVerdict {
  if (!isRecord(parsed)) return { ok: false, field: 'body' };
  if (tooDeep(parsed)) return { ok: false, field: 'nesting' };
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
  const maxTokens = parsed.max_tokens;
  return {
    ok: true,
    body: Buffer.from(JSON.stringify(parsed)),
    maxTokens: typeof maxTokens === 'number' && Number.isSafeInteger(maxTokens) && maxTokens > 0 ? maxTokens : undefined,
    webSearch,
  };
}

export function inspectBody(raw: Buffer): BodyVerdict {
  try {
    return inspectParsed(JSON.parse(UTF8.decode(raw)));
  } catch {
    return { ok: false, field: 'body' };
  }
}
