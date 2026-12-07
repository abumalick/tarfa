// A box's terminal output, with every string sequence dropped: OSC (clipboard, hyperlinks,
// titles, status, colour queries), DCS (tmux passthrough included), SOS, PM, APC and screen's
// `ESC k` title. It runs twice: in the attach proxy, between the box and the host pane, so host
// tmux never acts on or answers one (an OSC 52 query would read the host's paste buffer); and on
// the agent's stream to the phone, as a second layer (docs/BOXES.md).
//
// A sequence ends where a terminal ends it (ST, CAN, SUB, an ESC that starts another sequence,
// and BEL for an OSC only), and the state carries over chunk boundaries without buffering what it
// drops. Ending one later than a terminal would only drops more.
type State = 'ground' | 'escape' | 'string' | 'string-escape';

const STRING_INTRODUCERS = new Set([']', 'P', 'X', '^', '_', 'k']);
const C1_STRING_INTRODUCERS = new Set(['\x9d', '\x90', '\x98', '\x9e', '\x9f']);

export function boxOutputFilter(): (chunk: string) => string {
  let state: State = 'ground';
  let osc = false;
  return (chunk) => {
    let out = '';
    for (const ch of chunk) {
      if (state === 'string-escape') {
        state = 'escape';
        if (ch === '\\') {
          state = 'ground';
          continue;
        }
      }
      if (state === 'escape') {
        if (STRING_INTRODUCERS.has(ch)) {
          state = 'string';
          osc = ch === ']';
          continue;
        }
        out += '\x1b';
        state = 'ground';
      }
      if (state === 'string') {
        if (ch === '\x1b') state = 'string-escape';
        else if ((ch === '\x07' && osc) || ch === '\x9c' || ch === '\x18' || ch === '\x1a') state = 'ground';
        continue;
      }
      if (ch === '\x1b') state = 'escape';
      else if (C1_STRING_INTRODUCERS.has(ch)) {
        state = 'string';
        osc = ch === '\x9d';
      } else out += ch;
    }
    return out;
  };
}
