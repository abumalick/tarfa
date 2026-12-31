import { z } from 'zod';

export const STAGE_KINDS = ['active', 'waiting', 'done'] as const;
export type StageKind = (typeof STAGE_KINDS)[number];

export interface ProjectStage {
  name: string;
  kind: StageKind;
}

export interface WorkspaceStage {
  name: string;
  kind: StageKind;
  since: number;
}

export const DEFAULT_STAGES: readonly ProjectStage[] = [
  { name: 'To do', kind: 'active' },
  { name: 'In progress', kind: 'active' },
  { name: 'Blocked', kind: 'waiting' },
  { name: 'Always on', kind: 'waiting' },
  { name: 'Done', kind: 'done' },
];

export const stageKindSchema = z.enum(STAGE_KINDS);

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export function findStage(stages: readonly ProjectStage[], name: string): ProjectStage | undefined {
  return stages.find((s) => sameName(s.name, name));
}

// The stage of a workspace nobody staged: "In progress", else the first active stage; none in a
// list with no active stage. To do is for work set aside for later, so a new workspace starts in progress.
export function defaultStage(stages: readonly ProjectStage[]): ProjectStage | undefined {
  const named = findStage(stages, 'In progress');
  return named?.kind === 'active' ? named : stages.find((s) => s.kind === 'active');
}
