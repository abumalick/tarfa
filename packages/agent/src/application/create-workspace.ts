import { basename } from 'node:path';
import { DEFAULT_WORKSPACE_STATUS, type Workspace } from '@tarfa/contracts';
import type { TmuxPort } from '../ports/tmux-port';
import type { RecentStorePort } from '../ports/recent-store-port';
import type { PathResolver } from '../ports/path-resolver';
import type { DirectoryChecker } from '../ports/directory-checker';
import type { Clock } from '../ports/clock';
import type { IdGenerator } from '../ports/id-generator';
import { createWithFreshId } from './short-workspace-ids';
import type { BoxBackend } from '../ports/box-backend-port';
import { startBoxedWorkspace } from './spawn-workspace';

export interface CreateWorkspaceDeps {
  tmux: TmuxPort;
  recent: RecentStorePort;
  resolvePath: PathResolver;
  isDirectory: DirectoryChecker;
  clock: Clock;
  ids: IdGenerator;
  machineId: string;
  // Required for `box` only.
  boxes?: BoxBackend;
  sleep?: (ms: number) => Promise<void>;
}

export interface CreateWorkspaceInput {
  projectPath: string;
  command: string;
  box?: boolean;
}

// The create form's Claude launcher, `claude` or `claude --model '<model>'` (lib/core/launchers.ts):
// the only command a box runs, so nothing else on the command line may be silently dropped.
const BOXED_CLAUDE = /^claude(?: --model '([A-Za-z0-9._:/[\]-]+)')?$/;
const BOXED_DEFAULT_MODEL = 'opus[1m]';

export async function createWorkspace(
  deps: CreateWorkspaceDeps,
  input: CreateWorkspaceInput,
): Promise<Workspace> {
  const projectPath = deps.resolvePath(input.projectPath);
  // tmux's `new-session -c` silently runs the command in $HOME when the cwd is missing,
  // so reject up front rather than create a workspace pointing at the wrong directory.
  if (!(await deps.isDirectory(projectPath))) {
    throw new Error(`directory does not exist: ${projectPath}`);
  }
  const id = input.box
    ? await createBoxed(deps, projectPath, input.command)
    : await createWithFreshId(deps.ids, projectPath, (id) =>
        deps.tmux.createSession({ name: id, cwd: projectPath, command: input.command }),
      );
  await deps.recent.record(projectPath);
  const now = deps.clock.now();
  return {
    machineId: deps.machineId,
    id,
    name: basename(projectPath),
    projectPath,
    command: input.box ? 'box' : input.command,
    createdAt: now,
    lastActivityAt: now,
    status: DEFAULT_WORKSPACE_STATUS,
    ...(input.box ? { box: id } : {}),
  };
}

function createBoxed(deps: CreateWorkspaceDeps, cwd: string, command: string): Promise<string> {
  const launcher = BOXED_CLAUDE.exec(command);
  if (!launcher) throw new Error(`a box runs Claude Code from the Claude launcher only, not: ${command}`);
  return startBoxedWorkspace(
    {
      tmux: deps.tmux,
      ids: deps.ids,
      sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      ...(deps.boxes ? { boxes: deps.boxes } : {}),
    },
    { cwd, brief: '', model: launcher[1] ?? BOXED_DEFAULT_MODEL, extras: [] },
  );
}
