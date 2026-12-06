import { describe, expect, it } from 'vitest';
import { parseBoxName } from './name';

describe('parseBoxName', () => {
  it('accepts a lowercase name with digits and dashes', () => {
    expect(parseBoxName('feat-1')).toBe('feat-1');
    expect(parseBoxName('a'.repeat(31))).toBe('a'.repeat(31));
  });

  it.each(['../x', 'a;rm', 'A', '1x', '', '-a', 'a b', 'a\n', 'a'.repeat(32)])('refuses %j', (name) => {
    expect(() => parseBoxName(name)).toThrow('invalid box name');
  });
});
