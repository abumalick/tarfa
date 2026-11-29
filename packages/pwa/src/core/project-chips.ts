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
