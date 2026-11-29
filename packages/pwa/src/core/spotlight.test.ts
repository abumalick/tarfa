import { describe, it, expect } from 'vitest';
import type { Workspace } from '@tarfa/contracts';
import { spotlightChips, spotlightLabels } from './spotlight';
import { projectColor } from './project-colors';
import type { MachineConfig } from './settings-store';

const machines: MachineConfig[] = [{ id: 'm', name: 'm', addresses: ['wss://m'], agentKey: 'k', defaultPath: '/home/u/workspace' }];
const at = (id: string, root: string | null, over: Partial<Workspace> = {}): Workspace => ({
  machineId: 'm', id, name: id, projectPath: `/home/u/workspace/${root ?? 'plain'}`, command: 'bash', createdAt: 0, lastActivityAt: 0, status: 'idle',
  ...(root === null ? {} : { project: { root: `/home/u/workspace/${root}` } }),
  ...over,
});

describe('spotlightChips', () => {
  it('lists each project once, alphabetically, with its color', () => {
    const chips = spotlightChips([at('a', 'tool'), at('b', 'foo/web'), at('c', 'foo/web', { projectPath: '/home/u/workspace/foo/web/.worktrees/x' })], machines);
    expect(chips).toEqual([
      { label: 'tool', short: 'tool', color: projectColor({ label: 'tool' }) },
      { label: 'foo/web', short: 'web', color: projectColor({ label: 'foo/web' }) },
    ]);
  });

  it('orders chips by the name they show', () => {
    const chips = spotlightChips([at('a', 'zed/alpha'), at('b', 'beta'), at('c', 'acme/gamma')], machines);
    expect(chips.map((c) => c.short)).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('names a project by its full label when two would read the same', () => {
    const chips = spotlightChips([at('a', 'foo/app'), at('b', 'bar/app'), at('c', 'baz/web')], machines);
    expect(chips.map((c) => c.short)).toEqual(['bar/app', 'foo/app', 'web']);
  });

  it('gives no chip to a workspace whose agent sends no project', () => {
    expect(spotlightChips([at('a', 'tool'), at('b', null)], machines).map((c) => c.label)).toEqual(['tool']);
  });

  it("adds no chip for a child filed under another project's orchestrator", () => {
    const chips = spotlightChips([at('p', 'tool'), at('c', 'foo/web', { parentId: 'p' })], machines);
    expect(chips.map((c) => c.label)).toEqual(['tool']);
  });

  it('uses the declared color', () => {
    const [chip] = spotlightChips([at('a', 'tool', { project: { root: '/home/u/workspace/tool', color: '#1c805a', source: 'project' } })], machines);
    expect(chip!.color).toBe(projectColor({ label: 'tool', color: '#1c805a', source: 'project' }));
  });
});

describe('spotlightLabels', () => {
  it("files a nested child under its orchestrator's project", () => {
    const parent = at('p', 'tool');
    const child = at('c', 'foo/web', { parentId: 'p' });
    const labelOf = spotlightLabels([parent, child], machines);
    expect(labelOf(parent)).toBe('tool');
    expect(labelOf(child)).toBe('tool');
  });

  it('has no project for a workspace whose agent sends none', () => {
    const plain = at('a', null);
    expect(spotlightLabels([plain], machines)(plain)).toBeNull();
  });
});
