import type { Workspace } from '@tarfa/contracts';
import type { MachineConfig } from './settings-store';
import { projectLabel } from './project-folders';
import { nestingParents } from './nest-workspaces';
import { projectColor } from './project-colors';

export interface ProjectChip {
  label: string;
  color: string;
}

// The project a row is filed under for the chips: its own, or its orchestrator's for a nested child, so a child
// working elsewhere stays with the parent it reports to. Null from an agent that sends no project.
export function chipLabels(
  workspaces: readonly Workspace[],
  machines: readonly MachineConfig[],
): (ws: Workspace) => string | null {
  const nestingParent = nestingParents(workspaces);
  return (ws) => projectLabel(machines, nestingParent(ws) ?? ws);
}

// One chip per project a row can be filed under (top-level rows: a child rides with its
// orchestrator), named by its path relative to the workspace folder and alphabetical, so chips
// stay put as urgency reorders the rows.
export function deriveProjectChips(workspaces: readonly Workspace[], machines: readonly MachineConfig[]): ProjectChip[] {
  const nestingParent = nestingParents(workspaces);
  const projects = new Map<string, Workspace>();
  for (const ws of workspaces) {
    if (nestingParent(ws)) continue;
    const label = projectLabel(machines, ws);
    if (label !== null && !projects.has(label)) projects.set(label, ws);
  }
  return [...projects.entries()]
    .map(([label, ws]) => ({ label, color: projectColor({ label, color: ws.project?.color, source: ws.project?.source }) }))
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }) || a.label.localeCompare(b.label));
}

// The chips of one top folder, each named without it. `folder` is null for the last block, which
// gathers the projects alone in their top folder: a heading each would cost a line per chip.
export interface ProjectChipGroup {
  folder: string | null;
  chips: (ProjectChip & { name: string })[];
}

// The search starts past the first character, so an absolute path's top folder reads `/srv`.
function topFolder(label: string): string {
  const slash = label.indexOf('/', 1);
  return slash === -1 ? label : label.slice(0, slash);
}

// Blocks and chips keep the order of `chips`. A project that is a top folder itself keeps its name
// in its own block.
export function groupProjectChips(chips: readonly ProjectChip[]): ProjectChipGroup[] {
  const byFolder = new Map<string, ProjectChip[]>();
  for (const chip of chips) {
    const folder = topFolder(chip.label);
    byFolder.set(folder, [...(byFolder.get(folder) ?? []), chip]);
  }
  const groups: ProjectChipGroup[] = [];
  const alone: ProjectChipGroup = { folder: null, chips: [] };
  for (const [folder, members] of byFolder) {
    if (members.length === 1) alone.chips.push({ ...members[0]!, name: members[0]!.label });
    else groups.push({ folder, chips: members.map((c) => ({ ...c, name: c.label === folder ? c.label : c.label.slice(folder.length + 1) })) });
  }
  return alone.chips.length > 0 ? [...groups, alone] : groups;
}
