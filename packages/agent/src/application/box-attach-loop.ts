import { shellQuote } from './agent-env';

// A boxed workspace's pane only attaches to the box, over ssh: re-attaching after a drop keeps
// the pane, and so the workspace, alive while the box goes on.
export function boxAttachLoop(argv: string[]): string {
  return `while :; do ${argv.map(shellQuote).join(' ')}; sleep 2; done`;
}
