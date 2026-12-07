import { describe, it, expect } from 'vitest';
import { boxOutputFilter } from './box-output-filter';

// A model of the receiving terminal's parser (VT500, Paul Williams' states, as tmux and xterm.js
// implement them), reduced to what matters here: does the filtered output ever put it in a string
// state (OSC, DCS, SOS, PM, APC, or tmux's `ESC k` rename), or dispatch a window op (a CSI with
// final `t` and no intermediate, title push and pop among them)? Pessimistic where the two differ: a
// code point at or above U+00A0 keeps an escape or CSI state open (it might in tmux, which reads
// bytes), and C1 controls are tried both ways (xterm.js acts on them, tmux does not).
type ModelState = 'ground' | 'escape' | 'escint' | 'csi' | 'string';

function unsafe(text: string, c1: boolean): boolean {
  let state: ModelState = 'ground';
  let intermediate = false;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (c === 0x18 || c === 0x1a) {
      state = 'ground';
      continue;
    }
    if (c === 0x1b) {
      state = 'escape';
      continue;
    }
    if (c1 && c >= 0x80 && c <= 0x9f) {
      if ([0x90, 0x98, 0x9d, 0x9e, 0x9f].includes(c)) return true;
      state = c === 0x9b ? 'csi' : 'ground';
      intermediate = false;
      continue;
    }
    const c0 = c < 0x20 || c === 0x7f;
    switch (state) {
      case 'ground':
        break;
      case 'escape':
        if (c0 || c >= 0x80) break;
        if (']PX^_k'.includes(ch)) return true;
        if (c <= 0x2f) state = 'escint';
        else state = ch === '[' ? 'csi' : 'ground';
        intermediate = false;
        break;
      case 'escint':
        if (c0 || c >= 0x80 || c <= 0x2f) break;
        state = 'ground';
        break;
      case 'csi':
        if (c >= 0x20 && c <= 0x2f) intermediate = true;
        if (c0 || c >= 0x80 || c <= 0x3f) break;
        if (ch === 't' && !intermediate) return true;
        state = 'ground';
        break;
    }
  }
  return false;
}

// mulberry32: a seeded generator, so a failure reproduces.
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABET = [
  '\x1b', '\x1b', '\x1b', '\x1b', ']', ']', 'P', 'X', '^', '_', 'k', '\\', '[', '\x07', '\r', '\n', '\x00', '\x08',
  '\x18', '\x1a', '\x7f', '\x9b', '\x9c', '\x9d', '\x90', '\x98', '\x9e', '\x9f', '\x85', ' ', '(', '0', '1', '2', '3', ';', 't',
  'a', 'é', ' ',
];

const REVIEWER = [
  '\x1b\r]52;c;Y3I=\x07',
  '\x1b\x1b]x\x07]52;c;?\x07',
  '\x1b]x\x1b\r]52;c;?\x07',
  '\x1b\x07]52;c;?\x07',
  '\x1b\x9dx\x9c]52;c;?\x07',
  '\x1bPtmux;\x1b\x1b]52;c;?\x07\x1b\\',
  '\x1b[1;23;0t',
  '\x1b[023t',
  '\x9b22t',
];

function check(input: string, chunks: string[]): void {
  const filter = boxOutputFilter();
  const output = chunks.map(filter).join('');
  for (const c1 of [true, false]) {
    if (unsafe(output, c1)) throw new Error(`string state or window op reached (c1 ${c1}) from ${JSON.stringify(input)} -> ${JSON.stringify(output)}`);
  }
}

describe('boxOutputFilter against a model of the terminal parser', () => {
  it('the model itself sees the bypasses unfiltered', () => {
    for (const payload of REVIEWER) expect(unsafe(payload, false) || unsafe(payload, true)).toBe(true);
  });

  it('never lets the output reach a string state or a window op: the reviewer payloads, split anywhere', () => {
    for (const payload of REVIEWER) {
      check(payload, [payload]);
      for (let i = 1; i < payload.length; i++) check(payload, [payload.slice(0, i), payload.slice(i)]);
    }
  });

  it('never lets the output reach a string state or a window op: 200k seeded random sequences', () => {
    const random = rng(0x7a4fa);
    for (let n = 0; n < 200_000; n++) {
      const length = 1 + Math.floor(random() * 16);
      let input = '';
      for (let i = 0; i < length; i++) input += ALPHABET[Math.floor(random() * ALPHABET.length)];
      const cut = Math.floor(random() * (input.length + 1));
      check(input, [input.slice(0, cut), input.slice(cut)]);
    }
  });
});
