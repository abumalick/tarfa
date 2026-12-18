import { describe, it, expect } from 'vitest';
import type { Workspace } from '@tarfa/contracts';
import { deriveProjectChips, chipLabels } from './project-chips';
import { projectColor } from './project-colors';
import type { MachineConfig } from './settings-store';

const machines: MachineConfig[] = [{ id: 'm', name: 'm', addresses: ['wss://m'], agentKey: 'k', defaultPath: '/home/u/workspace' }];
const at = (id: string, root: string | null, over: Partial<Workspace> = {}): Workspace => ({
  machineId: 'm', id, name: id, projectPath: `/home/u/workspace/${root ?? 'plain'}`, command: 'bash', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback',
  ...(root === null ? {} : { project: { root: `/home/u/workspace/${root}` } }),
  ...over,
});

describe('deriveProjectChips', () => {
  it('lists each project once, alphabetically, with its color', () => {
    const chips = deriveProjectChips([at('a', 'tool'), at('b', 'foo/web'), at('c', 'foo/web', { projectPath: '/home/u/workspace/foo/web/.worktrees/x' })], machines);
    expect(chips).toEqual([
      { label: 'foo/web', color: projectColor({ label: 'foo/web' }) },
      { label: 'tool', color: projectColor({ label: 'tool' }) },
    ]);
  });

  it('names each chip by its path relative to the workspace folder, in that order', () => {
    const chips = deriveProjectChips([at('a', 'zed/alpha'), at('b', 'beta'), at('c', 'Acme/gamma')], machines);
    expect(chips.map((c) => c.label)).toEqual(['Acme/gamma', 'beta', 'zed/alpha']);
  });

  it('gives no chip to a workspace whose agent sends no project', () => {
    expect(deriveProjectChips([at('a', 'tool'), at('b', null)], machines).map((c) => c.label)).toEqual(['tool']);
  });

  it("adds no chip for a child filed under another project's orchestrator", () => {
    const chips = deriveProjectChips([at('p', 'tool'), at('c', 'foo/web', { parentId: 'p' })], machines);
    expect(chips.map((c) => c.label)).toEqual(['tool']);
  });

  it('uses the declared color', () => {
    const [chip] = deriveProjectChips([at('a', 'tool', { project: { root: '/home/u/workspace/tool', color: '#1c805a', source: 'project' } })], machines);
    expect(chip!.color).toBe(projectColor({ label: 'tool', color: '#1c805a', source: 'project' }));
  });
});

describe('chipLabels', () => {
  it("files a nested child under its orchestrator's project", () => {
    const parent = at('p', 'tool');
    const child = at('c', 'foo/web', { parentId: 'p' });
    const labelOf = chipLabels([parent, child], machines);
    expect(labelOf(parent)).toBe('tool');
    expect(labelOf(child)).toBe('tool');
  });

  it('has no project for a workspace whose agent sends none', () => {
    const plain = at('a', null);
    expect(chipLabels([plain], machines)(plain)).toBeNull();
  });
});
