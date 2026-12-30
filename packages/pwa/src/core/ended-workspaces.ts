import type { EndedWorkspace } from '@tarfa/contracts';

// Where the setup guide explains the memory caps that keep one runaway job from taking the
// machine down: the usual reason a workspace ends without being closed.
export const MEMORY_CAPS_DOC_URL =
  'https://github.com/abumalick/tarfa/blob/main/docs/SETUP-MACHINE.md#2-keep-one-runaway-job-from-freezing-the-machine';

export type EndedRow = EndedWorkspace & { machineId: string };

// Keyed by connection id, like workspaces: Resume is routed by it.
export function endedRows(byMachine: Record<string, EndedWorkspace[]>): EndedRow[] {
  return Object.entries(byMachine)
    .flatMap(([machineId, rows]) => rows.map((r) => ({ ...r, machineId })))
    .sort((a, b) => b.endedAt - a.endedAt);
}
