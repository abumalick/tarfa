// A box's terminal output, with every string sequence dropped: OSC (clipboard, hyperlinks,
// titles, status, colour queries), DCS (tmux passthrough included), SOS, PM, APC and tmux's
// `ESC k` rename; also every window op (a CSI with final `t` and no intermediate): a title push or
// pop (22 or 23, as any parameter) could undo a rename, and the rest only resize or report. It
// runs twice: in the attach proxy, between the box and the host pane, so host tmux never acts on
// or answers one (an OSC 52 query would read the host's paste buffer); and on the agent's stream
// to the phone, as a second layer (docs/BOXES.md).
//
// It follows the receiving terminal's own parser states (VT500, as tmux and xterm.js implement
// them) and never emits what would move that parser into a string state:
// - An ESC is held until the character that decides what it starts. A terminal's escape state
//   survives C0 controls and DEL (they act, and the ESC still applies to what follows) and a
//   repeated ESC (which only restarts it), so those go out alone while the ESC waits.
// - The ESC leaves only with an ASCII character that starts no string; with CAN, SUB or any
//   code point from U+0080 it is dropped (they cancel it, or a parser reading bytes might keep it
//   open), and the character is read as from ground.
// - C1 string introducers (U+0090, U+0098, U+009D, U+009E, U+009F) are never emitted.
// A string ends at ST, CAN, SUB, an ESC (held as above), U+009C, and BEL for an OSC only; ending
// one later than a terminal would only drops more. State carries across chunks; only an
// unfinished CSI is buffered, and only up to CSI_MAX.
type State = 'ground' | 'escape' | 'escape-intermediate' | 'csi' | 'csi-drop' | 'string';

const STRING_INTRODUCERS = new Set([']', 'P', 'X', '^', '_', 'k']);
const C1_STRING_INTRODUCERS = new Set(['\x90', '\x98', '\x9d', '\x9e', '\x9f']);
const CSI_MAX = 64;
const WINDOW_OP = /^(?:\x1b\[|\x9b)[^ -/]*t$/;

const isC0 = (ch: string) => ch < ' ' || ch === '\x7f';
const isCancel = (ch: string) => ch === '\x18' || ch === '\x1a';
const isC1 = (ch: string) => ch >= '\x80' && ch <= '\x9f';

export function boxOutputFilter(): (chunk: string) => string {
  let state: State = 'ground';
  let osc = false;
  let csi = '';
  return (chunk) => {
    let out = '';
    const ground = (ch: string) => {
      state = 'ground';
      if (ch === '\x1b') state = 'escape';
      else if (C1_STRING_INTRODUCERS.has(ch)) {
        state = 'string';
        osc = ch === '\x9d';
      } else if (ch === '\x9b') {
        state = 'csi';
        csi = ch;
      } else out += ch;
    };
    for (const ch of chunk) {
      switch (state) {
        case 'ground':
          ground(ch);
          break;
        case 'escape':
          if (ch === '\x1b') break;
          if (isCancel(ch) || ch >= '\x80') ground(ch);
          else if (isC0(ch)) out += ch;
          else if (STRING_INTRODUCERS.has(ch)) {
            state = 'string';
            osc = ch === ']';
          } else if (ch === '\\') state = 'ground';
          else if (ch === '[') {
            state = 'csi';
            csi = '\x1b[';
          } else {
            out += `\x1b${ch}`;
            state = ch < '0' ? 'escape-intermediate' : 'ground';
          }
          break;
        case 'escape-intermediate':
          if (ch === '\x1b') state = 'escape';
          else if (isCancel(ch) || isC1(ch)) ground(ch);
          else {
            out += ch;
            if (!isC0(ch) && ch >= '0' && ch <= '~') state = 'ground';
          }
          break;
        case 'csi':
        case 'csi-drop':
          if (ch === '\x1b') state = 'escape';
          else if (isCancel(ch) || isC1(ch)) ground(ch);
          else if (isC0(ch)) out += ch;
          else if (ch >= '@' && ch <= '~') {
            if (state === 'csi' && !WINDOW_OP.test(csi + ch)) out += csi + ch;
            state = 'ground';
          } else if (state === 'csi') {
            csi += ch;
            if (csi.length > CSI_MAX) state = 'csi-drop';
          }
          break;
        case 'string':
          if (ch === '\x1b') state = 'escape';
          else if ((ch === '\x07' && osc) || ch === '\x9c' || isCancel(ch)) state = 'ground';
          break;
      }
    }
    return out;
  };
}
