import { describe, it, expect } from 'vitest';
import { projectColor, toOklch } from './project-colors';

const hue = (hex: string) => toOklch(hex).H;
const hueGap = (a: number, b: number) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));

describe('projectColor', () => {
  it('gives the same input the same color every time', () => {
    const input = { label: 'acme-org/widgets', color: '#1c805a', source: 'project' as const };
    expect(projectColor(input)).toBe(projectColor({ ...input }));
    expect(projectColor({ label: 'notes' })).toBe(projectColor({ label: 'notes' }));
  });

  it("keeps a declared color's hue", () => {
    for (const brand of ['#e51620', '#0175c2', '#1c805a']) {
      expect(hueGap(hue(projectColor({ label: 'x', color: brand, source: 'project' })), hue(brand))).toBeLessThan(2);
    }
  });

  it('treats a background-like declared color as none', () => {
    for (const background of ['#000000', '#f6f3ec', '#1f2329']) {
      expect(projectColor({ label: 'acme', color: background, source: 'project' })).toBe(projectColor({ label: 'acme' }));
    }
  });

  it("shades a company color per project, keeping the company's hue", () => {
    const shades = ['acme-org/widgets', 'acme-org/gadgets', 'acme-org/sprockets'].map((label) =>
      projectColor({ label, color: '#0175c2', source: 'company' }),
    );
    for (const shade of shades) expect(hueGap(hue(shade), hue('#0175c2'))).toBeLessThan(2);
    expect(new Set(shades).size).toBeGreaterThan(1);
  });

  it('falls back to one hue per top folder, a shade per project', () => {
    const widgets = projectColor({ label: 'acme-org/widgets' });
    const gadgets = projectColor({ label: 'acme-org/gadgets' });
    expect(hueGap(hue(widgets), hue(gadgets))).toBeLessThan(2);
    const tops = ['foo', 'bar', 'baz', 'qux', 'acme-org', 'notes'].map((top) => hue(projectColor({ label: `${top}/app` })));
    expect(new Set(tops.map((h) => Math.round(h / 10))).size).toBeGreaterThan(2);
    expect(projectColor({ label: 'notes' })).toBe(projectColor({ label: 'notes' }));
  });

  it('keeps two projects that declare the same color identical', () => {
    const one = projectColor({ label: 'foo/one', color: '#1c805a', source: 'project' });
    const two = projectColor({ label: 'foo/two', color: '#1c805a', source: 'project' });
    expect(one).toBe(two);
  });

  it('stays readable on the dark list', () => {
    const inputs = [
      { label: 'a' },
      { label: 'b/c' },
      { label: 'd', color: '#14532d', source: 'project' as const },
      { label: 'e', color: '#ffc409', source: 'project' as const },
      { label: 'f/g', color: '#0175c2', source: 'company' as const },
    ];
    for (const input of inputs) {
      const L = toOklch(projectColor(input)).L;
      expect(L).toBeGreaterThanOrEqual(0.655);
      expect(L).toBeLessThanOrEqual(0.865);
    }
  });
});
