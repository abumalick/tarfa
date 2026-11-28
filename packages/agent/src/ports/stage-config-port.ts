import type { ProjectStage } from '@tarfa/contracts';

// The stage list of the project a workspace belongs to. Never throws.
export interface StageConfigPort {
  stagesFor(projectPath: string): Promise<ProjectStage[]>;
}
