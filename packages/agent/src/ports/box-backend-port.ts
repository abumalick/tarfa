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

/** Workspaces whose Claude Code runs in a box of the machine's box VM. */
export interface BoxBackend {
  /** The VM's unit is active and its state dir exists. Never starts the VM, never throws. */
  available(): Promise<boolean>;
  recipeFor(projectPath: string): Recipe | undefined;
  /** Checks the image, creates the box and pushes the project's HEAD with `launch`; removes the box on any failure after creating it. */
  start(name: string, projectPath: string, launch: BoxLaunch, extras: Extra[]): Promise<void>;
  attachArgv(name: string): string[];
  /** Fetches the box's commits into `box/<name>`, then removes the box; keeps it when the fetch fails. */
  collect(name: string, projectPath: string): Promise<{ fetched: number; removed: boolean; error?: string }>;
  list(): Promise<string[]>;
}
