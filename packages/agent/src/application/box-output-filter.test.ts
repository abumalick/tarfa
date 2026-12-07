import { describe, it, expect } from 'vitest';
import { boxOutputFilter } from './box-output-filter';

const ESC = '\x1b';
const ST = `${ESC}\\`;
const BEL = '\x07';

function run(chunks: string[]): string {
  const filter = boxOutputFilter();
  return chunks.map(filter).join('');
}

describe('boxOutputFilter', () => {
  // A terminal's escape state survives C0 controls and a repeated ESC, so a pending ESC must not
  // leave before the character that decides what it starts.
  it('holds an ESC across C0 controls and a repeated ESC, so it never pairs with a later introducer', () => {
    expect(run([`a${ESC}\r]52;c;Y3I=${BEL}b`])).toBe('a\rb');
    expect(run([`a${ESC}${BEL}]52;c;Y3I=${BEL}b`])).toBe(`a${BEL}b`);
    expect(run([`a${ESC}${ESC}]x${BEL}]52;c;?${BEL}b`])).toBe(`a]52;c;?${BEL}b`);
    expect(run([`a${ESC}\x9dx\x9c]52;c;?${BEL}b`])).toBe(`a]52;c;?${BEL}b`);
    // An ESC that ends a string is pending the same way.
    expect(run([`a${ESC}]x${ESC}\r]52;c;?${BEL}b`])).toBe('a\rb');
    expect(run([`a${ESC}]x${ESC}`, `\x7f]52;c;?${BEL}b`])).toBe('a\x7fb');
    expect(run([`a${ESC}Px${ESC}${ESC}\n]52;c;?${BEL}b`])).toBe('a\nb');
  });

  // A title push or pop (22 or 23, as any parameter) could undo a rename.
  it('drops every window op (CSI ... t without an intermediate)', () => {
    expect(run([`a${ESC}[22;0tb${ESC}[23;0tc${ESC}[23tdx${ESC}[22`, ';2te'])).toBe('abcdxe');
    expect(run([`a${ESC}[1;23;0tb${ESC}[023tc\x9b22td`])).toBe('abcd');
    expect(run([`a${ESC}[18tb${ESC}[8;24;80tc${ESC}[td`])).toBe('abcd');
  });

  it('keeps a CSI t with an intermediate, which is no window op', () => {
    expect(run([`${ESC}[5 t`])).toBe(`${ESC}[5 t`);
  });


  it('drops an OSC 52 clipboard write, ended by BEL or ST', () => {
    expect(run([`a${ESC}]52;c;aGVsbG8=${BEL}b`])).toBe('ab');
    expect(run([`a${ESC}]52;c;aGVsbG8=${ST}b`])).toBe('ab');
  });

  it('drops an OSC 8 hyperlink and keeps its label as plain text', () => {
    // As tmux re-emits it to its client: an id, and ST terminators.
    expect(run([`${ESC}]8;id=tmux1;https://example.com/x${ST}LABEL${ESC}]8;;${ST}\r\n`])).toBe('LABEL\r\n');
  });

  it('drops title, OSC 7501 and any other OSC', () => {
    expect(run([`${ESC}]0;spoof${BEL}${ESC}]2;spoof${ST}${ESC}]7501;state=done${ST}${ESC}]10;?${ST}x`])).toBe('x');
  });

  it('drops a sequence split across chunks, wherever the split falls', () => {
    const input = `a${ESC}]52;c;${'Q'.repeat(5000)}${ST}b${ESC}[31mc`;
    for (let i = 1; i < input.length; i += 7) {
      expect(run([input.slice(0, i), input.slice(i)])).toBe(`ab${ESC}[31mc`);
    }
    expect(run([...input])).toBe(`ab${ESC}[31mc`);
  });

  it('passes every other escape sequence through, an ESC at a chunk end included', () => {
    const csi = `${ESC}[?1049h${ESC}[1;1H${ESC}(B${ESC}[38;2;13;13;13mhi`;
    expect(run([csi])).toBe(csi);
    expect(run([`x${ESC}`, '[0m'])).toBe(`x${ESC}[0m`);
    // A second ESC cancels the first: one is enough.
    expect(run([`${ESC}${ESC}[0m`])).toBe(`${ESC}[0m`);
  });

  it('ends an OSC where a terminal does: CAN, SUB, or an ESC that starts another sequence', () => {
    expect(run([`${ESC}]52;c;x\x18after`])).toBe('after');
    expect(run([`${ESC}]52;c;x\x1aafter`])).toBe('after');
    expect(run([`${ESC}]52;c;x${ESC}[1mafter`])).toBe(`${ESC}[1mafter`);
    expect(run([`${ESC}]52;c;x${ESC}]8;;https://example.com${ST}after`])).toBe('after');
  });

  it('drops every other string sequence: DCS (passthrough included), SOS, PM, APC and a screen title', () => {
    // The doubled ESC ends the DCS where a terminal would; the OSC after it goes too.
    expect(run([`a${ESC}Ptmux;${ESC}${ESC}]52;c;cHQ=${BEL}${ST}b`])).toBe('ab');
    expect(run([`a${ESC}P+q544e${ST}b`])).toBe('ab');
    expect(run([`a${ESC}Xsos${ST}b${ESC}^pm${ST}c${ESC}_apc${ST}d${ESC}kname${ST}e`])).toBe('abcde');
    // BEL ends only an OSC: inside a DCS it is data, and dropping on is the safe side.
    expect(run([`a${ESC}Pq${BEL}hidden${ST}b`])).toBe('ab');
    expect(run(['a\x90dcs\x9cb\x98sos\x9cc\x9epm\x9cd\x9fapc\x9ce'])).toBe('abcde');
  });

  it('drops a C1 OSC (U+009D … U+009C) too', () => {
    expect(run(['a\x9d52;c;eA==\x9cb'])).toBe('ab');
  });
});
