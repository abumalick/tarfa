import type { Workspace } from '@tarfa/contracts';
import { isConnectable, type MachineConfig } from './settings-store';
import { displayProjectPath } from './resolve-path';
import { nestingParents } from './nest-workspaces';

// One entry of the workspace-list folder filter, in display order. `key` is the folder's full
// label path (what gets selected and persisted); `label` is that path relative to the nearest
// shown ancestor; `count` covers every session in the folder's subtree.
export interface ProjectFolder {
  key: string;
  label: string;
  count: number;
  depth: number;
}

// The project-folder label for a workspace: its projectPath shown relative to its machine's
// default path (the same transform as the workspace-list path). This is the grouping key, so
// the same relative path on different machines collapses into one folder.
export function projectFolderLabel(machines: readonly MachineConfig[], workspace: Workspace): string {
  const defaultPath = machines.find((m) => m.id === workspace.machineId)?.defaultPath;
  return displayProjectPath(defaultPath, workspace.projectPath);
}

// The folder each workspace is filed under for the filter: its orchestrator's when it nests
// under one, so a child working in another project stays with the parent it reports to.
function filingLabels(
  workspaces: readonly Workspace[],
  machines: readonly MachineConfig[],
): (ws: Workspace) => string {
  const nestingParent = nestingParents(workspaces);
  return (ws) => projectFolderLabel(machines, nestingParent(ws) ?? ws);
}

// How the selected folders read: `only` narrows the list to them, `hide` drops them. The two
// are mutually exclusive by nature — "hide bar, show only foo" is just "show only foo" — so
// this is a mode, not a per-folder tri-state.
export type FilterMode = 'only' | 'hide';

// Whether a session's label lies in the folder `key` or anywhere below it. The `/` boundary
// keeps `bar` from matching `bar-archive`.
function inFolder(label: string, key: string): boolean {
  return label === key || label.startsWith(`${key}/`);
}

// Every ancestor path of a label, then the label itself: `bar/qux/x` → bar, bar/qux, bar/qux/x.
// Splitting at each `/` after the first character keeps an absolute path's root as `/srv`.
function pathPrefixes(label: string): string[] {
  const prefixes: string[] = [];
  for (let i = 1; i < label.length; i++) if (label[i] === '/') prefixes.push(label.slice(0, i));
  prefixes.push(label);
  return prefixes;
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base' });

// Build the folder tree, alphabetical at every level. A folder gets its own entry when it
// holds sessions itself or branches into two or more subfolders; single-child chains in
// between are collapsed into their descendant's label (`acme/web-app`, not `acme` › `web-app`).
// A `selected` folder always keeps its own entry: one picked while it branched would otherwise
// fold away once a subfolder empties, leaving a live selection with no checkbox to untick.
export function deriveProjectFolders(
  workspaces: readonly Workspace[],
  machines: readonly MachineConfig[],
  selected: ReadonlySet<string> = new Set(),
): ProjectFolder[] {
  const own = new Set<string>();
  const subtreeCount = new Map<string, number>();
  const children = new Map<string, Set<string>>();
  const roots = new Set<string>();
  const labelOf = filingLabels(workspaces, machines);
  for (const ws of workspaces) {
    const label = labelOf(ws);
    own.add(label);
    let parent: string | null = null;
    for (const prefix of pathPrefixes(label)) {
      subtreeCount.set(prefix, (subtreeCount.get(prefix) ?? 0) + 1);
      if (parent === null) roots.add(prefix);
      else children.set(parent, (children.get(parent) ?? new Set<string>()).add(prefix));
      parent = prefix;
    }
  }

  const folders: ProjectFolder[] = [];
  const walk = (path: string, shownParent: string | null, depth: number) => {
    const kids = [...(children.get(path) ?? [])].sort(byName);
    const shown = own.has(path) || kids.length > 1 || selected.has(path);
    if (shown) {
      const label = shownParent === null ? path : path.slice(shownParent.length + 1);
      folders.push({ key: path, label, count: subtreeCount.get(path) ?? 0, depth });
    }
    for (const kid of kids) walk(kid, shown ? path : shownParent, shown ? depth + 1 : depth);
  };
  for (const root of [...roots].sort(byName)) walk(root, null, 0);
  return folders;
}

// Which persisted filter keys are still valid: a key stays while any session lies under it,
// even when the tree no longer shows that folder as its own entry (a parent collapses once
// only one project is left below it). Nothing is pruned until every connectable machine has
// listed: a machine offline or slower to answer contributes no workspaces, so its folders look
// vanished when they are only unknown, and pruning then would forget them for good.
export function pruneStaleFilter(
  selected: ReadonlySet<string>,
  workspaces: readonly Workspace[],
  machines: readonly MachineConfig[],
  listedMachines: readonly string[],
): string[] {
  const connectable = machines.filter(isConnectable);
  if (connectable.length === 0 || !connectable.every((m) => listedMachines.includes(m.id))) return [...selected];
  const labels = workspaces.map(filingLabels(workspaces, machines));
  return [...selected].filter((key) => labels.some((label) => inFolder(label, key)));
}

// Filter the list to (or away from) the selected folders and everything below them. An empty
// selection means "show all" in either mode and returns the input unchanged. Preserves the
// input order (the list is already status-sorted upstream).
export function filterWorkspaces(
  workspaces: Workspace[],
  machines: readonly MachineConfig[],
  selected: ReadonlySet<string>,
  mode: FilterMode,
): Workspace[] {
  if (selected.size === 0) return workspaces;
  const labelOf = filingLabels(workspaces, machines);
  return workspaces.filter((ws) => {
    const label = labelOf(ws);
    const inSelection = [...selected].some((key) => inFolder(label, key));
    return inSelection === (mode === 'only');
  });
}

// The project label of a workspace's repo (its root shown like the filter shows folders), or null
// from an agent that does not send `project`.
export function projectLabel(machines: readonly MachineConfig[], workspace: Workspace): string | null {
  if (!workspace.project) return null;
  const defaultPath = machines.find((m) => m.id === workspace.machineId)?.defaultPath;
  return displayProjectPath(defaultPath, workspace.project.root);
}

// The one project a folder entry stands for: the top-level rows filed in it (a child rides with
// its orchestrator, as in the filter) when they all share one project, else null.
export function folderProject(
  workspaces: readonly Workspace[],
  machines: readonly MachineConfig[],
  key: string,
): Workspace | null {
  const nestingParent = nestingParents(workspaces);
  const labelOf = filingLabels(workspaces, machines);
  const rows = workspaces.filter((ws) => !nestingParent(ws) && ws.project && inFolder(labelOf(ws), key));
  const labels = new Set(rows.map((ws) => projectLabel(machines, ws)));
  return labels.size === 1 ? rows[0]! : null;
}
