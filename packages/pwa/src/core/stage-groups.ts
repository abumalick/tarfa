import { defaultStage, type Workspace, type WorkspaceStage } from '@tarfa/contracts';
import { nestWorkspaces, type WorkspaceGroup } from './nest-workspaces';

type LegacyStatus = 'review' | 'blocked' | 'finished';
export type DisplayStage = WorkspaceStage & { legacy?: LegacyStatus };
// `none` holds the rows with no stage; its name is empty.
export type StageBucket = { name: string; kind: WorkspaceStage['kind'] | 'none'; groups: WorkspaceGroup[] };

const LEGACY_KIND = { review: 'waiting', blocked: 'waiting', finished: 'done' } as const;

// The stage a row shows: its own, else the one its legacy status stands for.
export function effectiveStage(ws: Workspace): DisplayStage | undefined {
  if (ws.stage) return ws.stage;
  if (ws.status !== 'review' && ws.status !== 'blocked' && ws.status !== 'finished') return undefined;
  return { name: ws.status, kind: LEGACY_KIND[ws.status], since: ws.lastActivityAt, legacy: ws.status };
}

const stageIndex = (ws: Workspace, name: string): number => {
  const i = ws.stages?.findIndex((s) => s.name === name) ?? -1;
  return i < 0 ? Number.POSITIVE_INFINITY : i;
};

export const homeGroups = (sorted: readonly Workspace[]): StageBucket[] => splitGroups(nestWorkspaces(sorted));

// One bucket per stage, filed by the orchestrator's stage so a thread stays together. Done stages
// come first, ready to close, then the active stages, the furthest along first (In progress before
// To do), then the rows with no stage, then the waiting stages in their list's order. `sorted` order is kept
// within every bucket; parked groups are left out.
export function splitGroups(groups: readonly WorkspaceGroup[]): StageBucket[] {
  const buckets = new Map<string, StageBucket & { rank: number; order: number }>();
  for (const group of groups) {
    if (group.workspace.status === 'parked') continue;
    const stage = effectiveStage(group.workspace);
    const kind = stage?.kind ?? 'none';
    const name = stage?.name ?? '';
    const key = `${kind}:${name}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      const index = stage ? stageIndex(group.workspace, stage.name) : 0;
      const rank = kind === 'active' ? (Number.isFinite(index) ? -index : 0.5) : index;
      bucket = { name, kind, groups: [], rank, order: buckets.size };
      buckets.set(key, bucket);
    }
    bucket.groups.push(group);
  }
  const kindRank = { done: 0, active: 1, none: 2, waiting: 3 };
  return [...buckets.values()]
    .sort((a, b) => kindRank[a.kind] - kindRank[b.kind] || a.rank - b.rank || a.order - b.order)
    .map(({ name, kind, groups }) => ({ name, kind, groups }));
}

export const needsYou = (ws: Workspace): boolean =>
  !ws.waiting && (ws.status === 'needs-feedback' || ws.status === 'needs-hands');

// Rows under a waiting or done stage, children included, that are not asking for anything (a
// permission prompt or a question still is): out of the way for "Next".
export const outOfTheWay = (buckets: readonly StageBucket[]): Workspace[] =>
  buckets
    .filter((b) => b.kind === 'waiting' || b.kind === 'done')
    .flatMap((b) => b.groups.flatMap((g) => [g.workspace, ...g.children]))
    .filter((ws) => !needsYou(ws));

// A row the done section offers to close: its own stage is done, whatever it is doing.
export const closable = (ws: Workspace): boolean => effectiveStage(ws)?.kind === 'done';

// The stage a row's one-tap ▶ moves it back to: the project's default active stage, for a row on
// any other stage that is not done (To do, Review, Blocked).
export function resumeStage(ws: Workspace): string | undefined {
  if (!ws.stage || ws.stage.kind === 'done') return undefined;
  const target = defaultStage(ws.stages ?? []);
  return target && target.name !== ws.stage.name ? target.name : undefined;
}
