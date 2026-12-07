import { shellQuote } from './agent-env';

// A boxed workspace's pane only attaches to the box, over ssh: re-attaching after a drop keeps
// the pane, and so the workspace, alive while the box goes on. Every attach runs under the
// filtering proxy, so no string sequence from the box reaches the host tmux (docs/BOXES.md).
export function boxAttachLoop(proxy: string[], argv: string[]): string {
  return `while :; do ${[...proxy, ...argv].map(shellQuote).join(' ')}; sleep 2; done`;
}
