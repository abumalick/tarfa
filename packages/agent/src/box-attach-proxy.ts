import * as pty from 'node-pty';
import { boxOutputFilter } from './application/box-output-filter';
import { childEnv } from './infrastructure/child-env';
import { isEntrypoint } from './infrastructure/package-root';

// `box-attach-proxy <attach argv…>`: what a boxed workspace's pane runs (boxAttachLoop). It gives
// the attach (ssh into the box's tmux) a terminal of its own and passes the box's output on to the
// host pane without any string sequence, so the host tmux never acts on one or answers one: a
// box's OSC 52 query would otherwise read the host's paste buffer (docs/BOXES.md). Input goes to
// the box untouched.
function main(argv: string[]): void {
  const [command, ...args] = argv;
  if (!command) {
    process.stderr.write('usage: box-attach-proxy <command> [args…]\n');
    process.exit(2);
  }
  const child = pty.spawn(command, args, {
    name: process.env.TERM ?? 'xterm-256color',
    cols: process.stdout.columns || 80,
    rows: process.stdout.rows || 24,
    cwd: process.cwd(),
    env: childEnv(),
  });
  const filter = boxOutputFilter();
  child.onData((data) => {
    const text = filter(data);
    if (text) process.stdout.write(text);
  });
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.on('data', (data: Buffer) => child.write(data));
  process.stdout.on('resize', () => child.resize(process.stdout.columns, process.stdout.rows));
  child.onExit(({ exitCode }) => {
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.exit(exitCode);
  });
}

if (isEntrypoint(import.meta.url, process.argv[1])) main(process.argv.slice(2));
