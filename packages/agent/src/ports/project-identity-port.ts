import type { WorkspaceProject } from '@tarfa/contracts';

// The project a workspace's folder belongs to and the color its `.tarfa.json` declares. Never
// throws: on any error the folder itself is the project, with no color.
export interface ProjectIdentityPort {
  identify(projectPath: string): Promise<WorkspaceProject>;
}
