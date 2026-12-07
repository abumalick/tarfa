// A box's terminal output reaches the phone without any OSC sequence. tmux re-emits a pane's
// OSC 52 (clipboard) and OSC 8 (hyperlink, a hidden target of any scheme) to its client, and
// neither can be turned off for one session: `set-clipboard` is a server option and the
// hyperlinks feature belongs to the client's terminal type. Every other OSC goes too, so a
// handler the phone gains later is closed to boxes by default (docs/BOXES.md).
//
// A sequence ends where xterm.js ends it (BEL, ST, CAN, SUB, or an ESC that starts another
// sequence), and the state carries over chunk boundaries without buffering what it drops.
type State = 'ground' | 'escape' | 'osc' | 'osc-escape';

export function boxOutputFilter(): (chunk: string) => string {
  let state: State = 'ground';
  return (chunk) => {
    let out = '';
    for (const ch of chunk) {
      if (state === 'osc-escape') {
        state = 'escape';
        if (ch === '\\') {
          state = 'ground';
          continue;
        }
      }
      if (state === 'escape') {
        if (ch === ']') {
          state = 'osc';
          continue;
        }
        out += '\x1b';
        state = 'ground';
      }
      if (state === 'osc') {
        if (ch === '\x1b') state = 'osc-escape';
        else if (ch === '\x07' || ch === '\x9c' || ch === '\x18' || ch === '\x1a') state = 'ground';
        continue;
      }
      if (ch === '\x1b') state = 'escape';
      else if (ch === '\x9d') state = 'osc';
      else out += ch;
    }
    return out;
  };
}
