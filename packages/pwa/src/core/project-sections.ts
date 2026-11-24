import type { Workspace } from '@tarfa/contracts';
import { nestWorkspaces, nestedOrder, type WorkspaceGroup } from './nest-workspaces';
import { homeGroups, splitGroups, type StageBucket } from './stage-groups';

export type ProjectSection = { label: string; groups: WorkspaceGroup[] };

// Without stages (the setting off): buckets the active (unparked) groups by project. `sorted` is
// already in urgency order, so a section takes the place of its first group, and a group is filed
// under its orchestrator's project: a child working in another folder stays beside the parent it
// reports to.
export function projectSections(
  sorted: readonly Workspace[],
  labelOf: (ws: Workspace) => string,
): ProjectSection[] {
  const sections = new Map<string, ProjectSection>();
  for (const group of nestWorkspaces(sorted)) {
    if (group.workspace.status === 'parked') continue;
    const label = labelOf(group.workspace);
    let section = sections.get(label);
    if (!section) sections.set(label, (section = { label, groups: [] }));
    section.groups.push(group);
  }
  return [...sections.values()];
}

export type StageSection = { label: string; buckets: StageBucket[] };

// The home list with stages, grouped by project: each project's stage buckets. A section takes
// the place of its first group.
export function homeSections(sorted: readonly Workspace[], labelOf: (ws: Workspace) => string): StageSection[] {
  const byLabel = new Map<string, WorkspaceGroup[]>();
  for (const group of nestWorkspaces(sorted)) {
    if (group.workspace.status === 'parked') continue;
    const label = labelOf(group.workspace);
    byLabel.set(label, [...(byLabel.get(label) ?? []), group]);
  }
  return [...byLabel].map(([label, members]) => ({ label, buckets: splitGroups(members) }));
}

// The order the home list reads in, folded stages included: the stage buckets (project by
// project when `labelOf` is given), then parked. Without stages: the rows, project by project
// when grouped, then parked.
export function listOrder(
  sorted: readonly Workspace[],
  labelOf: ((ws: Workspace) => string) | null,
  stages = true,
): Workspace[] {
  if (!stages) {
    if (!labelOf) return nestedOrder(sorted);
    return [
      ...projectSections(sorted, labelOf).flatMap((s) => s.groups.flatMap((g) => [g.workspace, ...g.children])),
      ...sorted.filter((ws) => ws.status === 'parked'),
    ];
  }
  const rows = (buckets: readonly StageBucket[]) =>
    buckets.flatMap((b) => b.groups.flatMap((g) => [g.workspace, ...g.children]));
  const parked = sorted.filter((ws) => ws.status === 'parked');
  if (!labelOf) return [...rows(homeGroups(sorted)), ...parked];
  return [...homeSections(sorted, labelOf).flatMap((s) => rows(s.buckets)), ...parked];
}
