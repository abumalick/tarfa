import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { carriesBody, withoutHopByHop } from './headers';

describe('withoutHopByHop', () => {
  it('drops hop-by-hop headers and those the Connection header names', () => {
    expect(
      withoutHopByHop({
        connection: 'close, X-Secret',
        'x-secret': 'a',
        'proxy-authorization': 'b',
        'transfer-encoding': 'chunked',
        'content-type': 'text/plain',
      }),
    ).toEqual({ 'content-type': 'text/plain' });
  });
});

describe('carriesBody', () => {
  const req = (headers: Record<string, string>) => ({ headers }) as unknown as IncomingMessage;

  it('sees a body in a chunked or non-zero-length request only', () => {
    expect(carriesBody(req({}))).toBe(false);
    expect(carriesBody(req({ 'content-length': '0' }))).toBe(false);
    expect(carriesBody(req({ 'content-length': '3' }))).toBe(true);
    expect(carriesBody(req({ 'transfer-encoding': 'chunked' }))).toBe(true);
  });
});
