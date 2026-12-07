import type { Recipe } from '@tarfa/box/recipe';
import type { Extra } from '@tarfa/box/transfer';

export type { Extra, Recipe };

/** What Claude Code starts with in a new box. */
export interface BoxLaunch {
  brief: string;
  model: string;
  name: string;
  notes?: string;
}

export interface BoxCollectResult {
  fetched: number;
  removed: boolean;
  error?: string;
  kept?: 'dirty';
}

/** Workspaces whose Claude Code runs in a box of the machine's box VM. */
export interface BoxBackend {
  /** The VM's unit is active and its state dir exists. Never starts the VM, never throws. */
  available(): Promise<boolean>;
  recipeFor(projectPath: string): Recipe | undefined;
  /** Checks the image, creates the box and pushes the project's HEAD with `launch`; removes the box on any failure after creating it. */
  start(name: string, projectPath: string, launch: BoxLaunch, extras: Extra[]): Promise<void>;
  attachArgv(name: string): string[];
  /** The filtering pty proxy every attach runs under (`box-attach-proxy`, docs/BOXES.md). */
  attachProxyArgv(): string[];
  /**
   * Fetches the box's commits into `box/<name>`, then removes the box; keeps it when the fetch fails.
   * A box with no new commits is removed when its work tree is clean, else kept (`kept: 'dirty'`).
   */
  collect(name: string, projectPath: string): Promise<BoxCollectResult>;
  list(): Promise<string[]>;
  /** Box names with a `box/<name>` branch in the project, which a new box of that name could not be collected into. */
  branches(projectPath: string): Promise<string[]>;
  /** Removes the box and whatever is in it. */
  remove(name: string): Promise<void>;
}
