import { defaultStage, sortByStatus, type Workspace } from '@tarfa/contracts';

// The workspace `tarfa next` names: the one that has needed the user longest, pinned ones first (the
// list's own order within "Needs you"), among those on their project's default stage ("In progress"),
// or on any stage with `all`. Unlike the app's list it does not lift children under their orchestrator.
export function nextForUser<W extends Workspace>(
  workspaces: readonly W[],
  opts: { caller?: string; skip?: readonly string[]; all?: boolean },
): { next: W | null; left: number } {
  const queue = sortByStatus(
    workspaces.filter(
      (w) =>
        w.status === 'needs-feedback' &&
        w.id !== opts.caller &&
        !opts.skip?.includes(w.id) &&
        (opts.all || !w.stage || w.stage.name === defaultStage(w.stages ?? [])?.name),
    ),
  ) as W[];
  return { next: queue[0] ?? null, left: Math.max(0, queue.length - 1) };
}
