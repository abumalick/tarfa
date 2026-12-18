import { DEFAULT_WORKSPACE_STATUS, defaultStage, type ProjectStage, type Workspace, type WorkspaceProject, type WorkspaceStage } from '@tarfa/contracts';
import type { TmuxPort } from '../ports/tmux-port';
import type { StatusStorePort } from '../ports/status-store-port';
import type { RepoRemotePort } from '../ports/repo-remote-port';
import type { ParkedStorePort, ParkedWorkspace } from '../ports/parked-store-port';
import type { ClaudeSessionsPort } from '../ports/claude-sessions-port';
import type { StageConfigPort } from '../ports/stage-config-port';
import type { ProjectIdentityPort } from '../ports/project-identity-port';
import { deriveWorkspaceName } from './derive-workspace-name';

export interface ListWorkspacesDeps {
  tmux: TmuxPort;
  machineId: string;
  sessionPrefix: string;
  // The stage reads are optional so non-display call sites can pass a bare fake.
  status: Pick<StatusStorePort, 'get' | 'getChangedAt' | 'getUrgent'> & Partial<Pick<StatusStorePort, 'getStage' | 'getStagedLast' | 'getTurnEnded'>>;
  // Optional so unit tests and non-display call sites can omit it; when present, each
  // workspace is stamped with its GitHub owner/repo (when the project has a GitHub remote).
  repoRemote?: RepoRemotePort;
  // Optional for the same reason. Parked workspaces have no tmux session, so they are
  // merged in from this store — that is what keeps them visible in the PWA with no
  // protocol change, and what stops the disappearance poll logging a spurious `exited`.
  parked?: Pick<ParkedStorePort, 'list'>;
  // Optional for the same reason. Supplies each live Claude Code session's address, keyed by
  // the tmux session it runs in — which is the workspace id, so the join needs no lookup.
  claudeSessions?: ClaudeSessionsPort;
  // Optional for the same reason. The sessions whose last main-loop tool call was SendMessage
  // (the status store's mark); a child among them is waiting on its orchestrator.
  messagedLast?: Pick<ReadonlySet<string>, 'has'>;
  // Optional for the same reason. Each workspace carries its project's stage list, so the phone
  // can offer the picker; without it no `stages` are listed.
  stageConfig?: Pick<StageConfigPort, 'stagesFor'>;
  // Optional for the same reason. Each workspace carries its project (root and declared color).
  projectIdentity?: Pick<ProjectIdentityPort, 'identify'>;
}

export async function listWorkspaces(deps: ListWorkspacesDeps): Promise<Workspace[]> {
  const sessions = await deps.tmux.listSessions(deps.sessionPrefix);
  const parked = (await deps.parked?.list()) ?? [];
  // Read once per listing rather than per workspace: one registry read covers them all.
  const addresses = (await deps.claudeSessions?.addressesByTmuxSession()) ?? {};
  const parkedIds = new Set(parked.map((p) => p.id));
  const paths = [...sessions.map((s) => s.startPath), ...parked.map((p) => p.projectPath)];
  const stagesByPath = await stagesOfProjects(deps.stageConfig, paths);
  const projectsByPath = await projectsOf(deps.projectIdentity, paths);
  const live = await Promise.all(
    sessions
      // A parked record shadows a live session of the same id. The only way that collision
      // arises is tmux-continuum resurrecting a parked id as a Claude-less shell; letting
      // the shell win would discard the record's claudeSessionId, which is the whole point
      // of parking. Startup reconciliation kills such orphans, so this is a safety net.
      .filter((s) => !parkedIds.has(s.name))
      .map(async (s) => {
        const github = (await deps.repoRemote?.getGithubRepo(s.startPath)) ?? undefined;
        const agentAddress = addresses[s.name];
        const status = deps.status.get(s.name) ?? DEFAULT_WORKSPACE_STATUS;
        // The mark outlives the turn (a permission prompt after a progress message), so it
        // counts only while the child is otherwise just `working`.
        const waitingOnParent = s.parent !== undefined && status === 'working' && (deps.messagedLast?.has(s.name) ?? false);
        // The same rule for a turn that ended on a waiting stage, with no parent required.
        const waiting = status === 'working' && (deps.status.getStagedLast?.(s.name) ?? false);
        const turnEnded = status === 'working' && (deps.status.getTurnEnded?.(s.name) ?? false);
        const stages = stagesByPath.get(s.startPath);
        // An old manual status (review, blocked, finished) still stands for its own stage.
        const legacy = status === 'review' || status === 'blocked' || status === 'finished';
        const stage = deps.status.getStage?.(s.name) ?? (legacy ? undefined : unstaged(stages, s.createdAt));
        return {
          machineId: deps.machineId,
          id: s.name,
          // A boxed one falls back to its id, not its folder: its locked title is only ever ours.
          name: deriveWorkspaceName(s.title, s.box ? s.name : s.startPath, s.command, s.name),
          projectPath: s.startPath,
          command: s.command,
          createdAt: s.createdAt,
          // The time the workspace entered its current status, so the PWA can order each
          // status group oldest-first. Falls back to creation time when never set.
          lastActivityAt: deps.status.getChangedAt(s.name) ?? s.createdAt,
          status,
          urgent: deps.status.getUrgent(s.name),
          ...(github ? { github } : {}),
          ...(agentAddress ? { agentAddress } : {}),
          ...(s.parent ? { parentId: s.parent } : {}),
          ...(s.box ? { box: s.box } : {}),
          ...(waitingOnParent ? { waitingOn: 'parent' as const } : {}),
          ...(s.program?.state === 'blocked' ? { asking: true } : {}),
          ...(stage ? { stage } : {}),
          ...(stages ? { stages } : {}),
          ...(waiting ? { waiting: true as const } : {}),
          ...(turnEnded ? { turnEnded: true as const } : {}),
          ...withProject(projectsByPath, s.startPath),
        };
      }),
  );
  return [
    ...live,
    ...parked.map((p) => {
      const stages = stagesByPath.get(p.projectPath);
      const stage = deps.status.getStage?.(p.id) ?? unstaged(stages, p.createdAt);
      return { ...toWorkspace(p, deps.machineId), ...(stage ? { stage } : {}), ...(stages ? { stages } : {}), ...withProject(projectsByPath, p.projectPath) };
    }),
  ];
}

// A workspace nobody staged reads as its project's default stage, without storing it.
const unstaged = (stages: readonly ProjectStage[] | undefined, since: number): WorkspaceStage | undefined => {
  const stage = stages && defaultStage(stages);
  return stage && { name: stage.name, kind: stage.kind, since };
};

async function stagesOfProjects(
  stageConfig: ListWorkspacesDeps['stageConfig'],
  paths: string[],
): Promise<Map<string, ProjectStage[]>> {
  if (!stageConfig) return new Map();
  return new Map(await Promise.all([...new Set(paths)].map(async (path) => [path, await stageConfig.stagesFor(path)] as const)));
}

async function projectsOf(
  projectIdentity: ListWorkspacesDeps['projectIdentity'],
  paths: string[],
): Promise<Map<string, WorkspaceProject>> {
  if (!projectIdentity) return new Map();
  return new Map(await Promise.all([...new Set(paths)].map(async (path) => [path, await projectIdentity.identify(path)] as const)));
}

const withProject = (projects: Map<string, WorkspaceProject>, path: string) => {
  const project = projects.get(path);
  return project ? { project } : {};
};

function toWorkspace(parked: ParkedWorkspace, machineId: string): Workspace {
  return {
    machineId,
    id: parked.id,
    name: parked.name,
    projectPath: parked.projectPath,
    command: parked.command,
    createdAt: parked.createdAt,
    lastActivityAt: parked.parkedAt,
    // Always `parked` — the record's existence IS the parked state, so this never consults
    // the status store (whose entry for a dead session is pruned at startup anyway).
    status: 'parked',
    urgent: false,
    ...(parked.parent ? { parentId: parked.parent } : {}),
    ...(parked.box ? { box: parked.box } : {}),
  };
}
