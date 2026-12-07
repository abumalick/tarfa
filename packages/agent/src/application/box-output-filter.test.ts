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
    expect(run([`${ESC}${ESC}[0m`])).toBe(`${ESC}${ESC}[0m`);
  });

  it('ends an OSC where a terminal does: CAN, SUB, or an ESC that starts another sequence', () => {
    expect(run([`${ESC}]52;c;x\x18after`])).toBe('after');
    expect(run([`${ESC}]52;c;x\x1aafter`])).toBe('after');
    expect(run([`${ESC}]52;c;x${ESC}[1mafter`])).toBe(`${ESC}[1mafter`);
    expect(run([`${ESC}]52;c;x${ESC}]8;;https://example.com${ST}after`])).toBe('after');
  });

  it('drops every other string sequence: DCS (passthrough included), SOS, PM, APC and a screen title', () => {
    // The doubled ESC ends the DCS where a terminal would and the OSC after it goes too; the
    // bare ESC and ST left over start nothing.
    expect(run([`a${ESC}Ptmux;${ESC}${ESC}]52;c;cHQ=${BEL}${ST}b`])).toBe(`a${ESC}${ST}b`);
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
