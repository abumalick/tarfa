import type { ProjectStage, WorkspaceStage } from './stage';
import type { WorkspaceStatus } from './workspace-status';

export interface Workspace {
  machineId: string;
  id: string;
  name: string;
  projectPath: string;
  command: string;
  createdAt: number;
  lastActivityAt: number;
  // Single flat status. Set by hooks (working/needs-feedback) or manually from
  // the PWA (any value); the next hook event overrides a manual choice. Defaults to `needs-feedback`.
  status: WorkspaceStatus;
  // The GitHub owner/repo parsed from the project's `origin` remote, when it is a GitHub URL.
  // Absent for non-GitHub or non-git projects. Additive/optional so a version-skewed rollout
  // degrades gracefully. The PWA uses it to build Issues/Projects links. `ownerType` (when the
  // agent could resolve it) picks the right Projects URL: orgs use /orgs/<owner>/projects,
  // users use /users/<owner>/projects. Absent → the PWA falls back to the user form.
  github?: { owner: string; repo: string; ownerType?: 'user' | 'org' };
  // Manual "pin to top" flag. When set, the workspace sorts above the non-urgent ones in
  // its own status group (never across groups). Orthogonal to status: it persists across
  // status changes until the user clears it. Additive/optional so a version-skewed rollout
  // degrades gracefully — an old agent omits it and it reads as not-urgent.
  urgent?: boolean;
  // The one workspace per machine the user speaks through: what it sends carries their authority
  // (docs/MESSAGING.md). Set from a paired phone only.
  lead?: true;
  // The name Claude Code's session registry gives the session running in this workspace —
  // the address other sessions message it by. Absent when the workspace runs something else
  // (zsh, Codex), when it is parked, or when the agent cannot read the registry. Additive/
  // optional so a version-skewed rollout degrades gracefully. Machine-scoped: an address is
  // only reachable from a session on the same machine.
  agentAddress?: string;
  // The workspace id of the orchestrator that spawned this one as its child (`tarfa spawn
  // --child`), on the same machine. Absent for an ordinary workspace. Stable: a workspace id
  // never changes, unlike the Claude session name other sessions message it by.
  parentId?: string;
  // The box (container) the workspace's Claude Code runs in; absent for a plain workspace.
  box?: string;
  // Set when this child's turn ended right after it messaged its orchestrator: the PWA labels
  // it "Needs orchestrator" while its status stays `working`. Derived from the durable
  // `messagedLast` mark in status.json, and only while the status is `working`.
  waitingOn?: 'parent';
  // Set while the pane shows a question or permission menu (OSC 7501 `blocked`), where space
  // is a menu key: the PWA then keeps Claude voice off and uses another preset. Only a tmux
  // patched for OSC 7501 reports it; absent otherwise and on an older agent.
  asking?: boolean;
  // The stage the user or Claude put this workspace in; absent until one is set. Orthogonal to
  // `status`, which stays the hooks' activity.
  stage?: WorkspaceStage;
  // The project's stage list, so the phone can offer it. Absent from an agent without the
  // `stages` feature.
  stages?: ProjectStage[];
  // Sent only by agents up to 0.1.18, which hold a turn ended on a waiting stage at `working`. The
  // PWA reads "Waiting": without it their rows would read Working with nothing running.
  waiting?: true;
  // Set while the status is `working` though the turn is over: it ended with background work
  // still running, or on a message to another session. The PWA reads "Waiting", while
  // `tarfa wait` goes on counting such a workspace as working.
  turnEnded?: true;
  // The project this workspace belongs to. Absent from an agent without `projectColors`.
  project?: WorkspaceProject;
}

// `root` is the main checkout of the workspace's git repo (absolute), so a repo's worktrees and
// subfolders share it. `color` is what a `.tarfa.json` declared, in the root (`project`) or in a
// folder above it (`company`); with none, the phone derives a color from the root's label.
export interface WorkspaceProject {
  root: string;
  color?: string;
  source?: 'project' | 'company';
}

export interface Machine {
  id: string;
  name: string;
  baseUrl: string;
  token: string;
}
