import { randomBytes } from 'node:crypto';
import { replaceControls } from '@tarfa/box/transfer';
import type { MessageDelivery } from '../ports/message-delivery-port.js';
import type { MessageLog } from '../ports/message-log-port.js';
import type { ParkedStorePort } from '../ports/parked-store-port.js';
import type { ProcessAncestry } from '../ports/process-ancestry-port.js';
import type { TmuxPort, TmuxSessionInfo } from '../ports/tmux-port.js';
import {
  cliOfCommand,
  formatAgentMessage,
  isNoDaemonCodex,
  relationOf,
  sessionOfCodexThread,
  type AgentCli,
  type Relation,
} from './agent-message.js';
import { deriveWorkspaceName } from './derive-workspace-name.js';

export type SendRefusal =
  | 'not run from a Tarfa workspace'
  | 'empty message'
  | 'a boxed workspace can only message its parent'
  | 'cannot message yourself'
  | `no workspace ${string} on this machine`
  | `${string} is parked; run tarfa unpark ${string} first`
  | `${string} is parked; it gets messages again once it is reopened`
  | `${string} runs no claude, codex or pi`
  | `${string} was started with --no-daemon`
  | `delivery failed: ${string}`;

export interface SendMessageDeps {
  tmux: TmuxPort;
  parked: ParkedStorePort;
  ancestry: ProcessAncestry;
  delivery: MessageDelivery;
  log: MessageLog;
  machineId: string;
  sessionPrefix: string;
  now: () => number;
  isLead: (workspaceId: string) => boolean;
  // The id in each message's from line; random outside tests.
  messageId?: () => string;
  onSent: (senderId: string) => void;
}

export type SendResult = { result: 'delivered' } | { result: 'refused'; reason: SendRefusal };

// The name goes inside a one-line header: a newline or quote in it could forge header fields.
function headerSafe(name: string): string {
  return name.replace(/[\p{Cc}"]/gu, ' ').replace(/\s+/g, ' ').trim();
}

export async function sendMessage(
  deps: SendMessageDeps,
  // `codexThread` comes from Codex under its daemon, whose tools run outside the pane: it names
  // the sender in place of the pane and pid. Any process of this user could claim one (accepted).
  req: { pane: string; pid: number; to: string; body: string; codexThread?: string },
): Promise<SendResult> {
  return dispatch(
    deps,
    req,
    () => resolveCaller(deps, req),
    (sender) => (req.to === sender.name ? 'cannot message yourself' : null),
    (to) => `${to} is parked; run tarfa unpark ${to} first`,
    undefined,
    (sender) => speaksAsLead(deps, sender.name, req),
  );
}

// Only the lead's own pane speaks for the user: a window another workspace opened in its session, or
// a session renamed to a parked lead's id, sends as anyone would.
async function speaksAsLead(deps: SendMessageDeps, id: string, req: { pane: string; codexThread?: string }): Promise<boolean> {
  if (!deps.isLead(id) || req.codexThread !== undefined || (await deps.parked.get(id))) return false;
  const first = await deps.tmux.panePid?.(id);
  return first != null && first === (await deps.tmux.pidOfPane?.(req.pane));
}

// A boxed workspace's send. The sender is the session whose box channel carried the line, never
// one the line names; it may message its parent only, with no authority over it. The body comes
// from the box, so no control or layout character of it reaches the parent's terminal.
export async function sendFromBox(
  deps: Omit<SendMessageDeps, 'ancestry' | 'isLead'>,
  req: { session: string; box: string; to: string; body: string },
): Promise<SendResult> {
  return dispatch(
    deps,
    { to: req.to, body: replaceControls(req.body, { layout: true }) },
    async () => {
      const sender = (await deps.tmux.listSessions(deps.sessionPrefix)).find((s) => s.name === req.session);
      return sender?.box !== undefined && sender.box === req.box ? sender : null;
    },
    (sender) => (sender.parent !== undefined && req.to === sender.parent ? null : 'a boxed workspace can only message its parent'),
    (to) => `${to} is parked; it gets messages again once it is reopened`,
    'boxed-child',
  );
}

// A boxed workspace runs Claude Code whatever its stored command says.
const cliOfSession = (s: TmuxSessionInfo): AgentCli | null => (s.box ? 'claude' : cliOfCommand(s.command));

async function dispatch(
  deps: Omit<SendMessageDeps, 'ancestry' | 'isLead'>,
  req: { to: string; body: string },
  resolveSender: () => Promise<TmuxSessionInfo | null>,
  refusalFor: (sender: TmuxSessionInfo) => SendRefusal | null,
  parkedRefusal: (to: string) => SendRefusal,
  fixedRelation?: Relation,
  leads: (sender: TmuxSessionInfo) => Promise<boolean> = async () => false,
): Promise<SendResult> {
  const bytes = Buffer.byteLength(req.body, 'utf8');
  let from = '';
  let relation: Relation = fixedRelation ?? 'peer';
  let cli: AgentCli | null = null;

  const refuse = async (reason: SendRefusal): Promise<SendResult> => {
    await record('refused', reason);
    return { result: 'refused', reason };
  };
  const record = async (outcome: 'delivered' | 'refused', reason?: string): Promise<void> => {
    try {
      await deps.log.append({
        at: deps.now(),
        from,
        to: req.to,
        relation,
        cli,
        outcome,
        ...(reason !== undefined ? { reason } : {}),
        bytes,
      });
    } catch {
      // Logging is best-effort: it never changes the outcome.
    }
  };

  if (req.body.trim() === '') return refuse('empty message');

  const sender = await resolveSender();
  if (!sender) return refuse('not run from a Tarfa workspace');
  from = sender.name;

  const refusal = refusalFor(sender);
  if (refusal) return refuse(refusal);

  const sessions = await deps.tmux.listSessions(deps.sessionPrefix);
  const recipient = sessions.find((s) => s.name === req.to);
  if (!recipient) {
    if (await deps.parked.get(req.to)) return refuse(parkedRefusal(req.to));
    return refuse(`no workspace ${req.to} on this machine`);
  }

  relation =
    fixedRelation ??
    relationOf(
      { id: sender.name, parentId: sender.parent, lead: await leads(sender) },
      { id: recipient.name, parentId: recipient.parent, box: recipient.box },
    );
  cli = cliOfSession(recipient);
  if (!cli) return refuse(`${req.to} runs no claude, codex or pi`);
  if (isNoDaemonCodex(recipient.command)) return refuse(`${req.to} was started with --no-daemon`);

  const text = formatAgentMessage({
    from: {
      id: sender.name,
      name: headerSafe(deriveWorkspaceName(sender.title, sender.startPath, sender.command, sender.name)),
      cli: cliOfSession(sender) ?? 'shell',
    },
    relation,
    machineId: deps.machineId,
    msgId: (deps.messageId ?? (() => randomBytes(4).toString('hex')))(),
    body: req.body,
  });
  const delivered = await deps.delivery.deliver(
    {
      id: recipient.name,
      from: sender.name,
      cli,
      command: recipient.command,
      ...(recipient.box ? { box: recipient.box } : {}),
      ...(recipient.codexThread ? { codexThread: recipient.codexThread } : {}),
    },
    text,
  );
  if (!delivered.ok) return refuse(`delivery failed: ${delivered.reason}`);

  await record('delivered');
  deps.onSent(sender.name);
  return { result: 'delivered' };
}

// Proven against the pane $TMUX_PANE names, not the session's first one: a send from a second
// window descends from its own pane only.
// The workspace a local command (`tarfa send`, tarfa-open.sh) runs in: the session of its pane,
// proven by the pane's process being one of its ancestors, or the workspace of a Codex thread.
export async function resolveCaller(
  deps: Pick<SendMessageDeps, 'tmux' | 'ancestry' | 'sessionPrefix'>,
  req: { pane: string; pid: number; codexThread?: string },
): Promise<TmuxSessionInfo | null> {
  return req.codexThread !== undefined
    ? sessionOfCodexThread(await deps.tmux.listSessions(deps.sessionPrefix), req.codexThread)
    : resolveSender(deps, req.pane, req.pid);
}

async function resolveSender(deps: Pick<SendMessageDeps, 'tmux' | 'ancestry' | 'sessionPrefix'>, pane: string, pid: number): Promise<TmuxSessionInfo | null> {
  if (!deps.tmux.sessionOfPane || !deps.tmux.pidOfPane) return null;
  const name = await deps.tmux.sessionOfPane(pane);
  if (!name) return null;
  const session = (await deps.tmux.listSessions(deps.sessionPrefix)).find((s) => s.name === name);
  if (!session) return null;
  const panePid = await deps.tmux.pidOfPane(pane);
  if (panePid === null || !(await deps.ancestry.isAncestor(panePid, pid))) return null;
  return session;
}
