import type { Workspace } from '@tarfa/contracts';
import { nestWorkspaces, nestedOrder, type WorkspaceGroup } from './nest-workspaces';
import { closable, homeGroups, splitGroups, type StageBucket } from './stage-groups';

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

// The home list with stages, grouped by project: each project's stage buckets, the done ones left
// to `doneBuckets`. A section takes the place of its first group.
export function homeSections(sorted: readonly Workspace[], labelOf: (ws: Workspace) => string): StageSection[] {
  const byLabel = new Map<string, WorkspaceGroup[]>();
  for (const group of nestWorkspaces(sorted)) {
    if (group.workspace.status === 'parked' || closable(group.workspace)) continue;
    const label = labelOf(group.workspace);
    byLabel.set(label, [...(byLabel.get(label) ?? []), group]);
  }
  return [...byLabel].map(([label, members]) => ({ label, buckets: splitGroups(members) }));
}

// The done stages of every project, listed once above the project sections.
export const doneBuckets = (sorted: readonly Workspace[]): StageBucket[] =>
  homeGroups(sorted).filter((b) => b.kind === 'done');

// The order Next walks, folded stages included: the stage buckets (project by project when
// `labelOf` is given), the done ones last, then parked. Without stages: the rows, project by
// project when grouped, then parked. The list shows the done section first; Next keeps it last,
// so an in-progress child of a done orchestrator comes after the other rows.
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
  const done = rows(doneBuckets(sorted));
  if (!labelOf) return [...rows(homeGroups(sorted).filter((b) => b.kind !== 'done')), ...done, ...parked];
  return [...homeSections(sorted, labelOf).flatMap((s) => rows(s.buckets)), ...done, ...parked];
}
