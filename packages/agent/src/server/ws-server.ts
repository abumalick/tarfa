import { randomBytes } from 'node:crypto';
import type { ClaudeVoice } from '../application/claude-voice';
import type { VoiceCall } from '../application/voice-call';
import { constantTimeEqual } from '@tarfa/secure-channel';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { FEATURES, NoiseClientConnection, type NoiseClientConnectionOptions } from './noise-client-connection';
import type { FrameSocket } from '../ports/frame-socket';
import type { ClientConnection } from '../ports/client-connection';
import type { AddressInfo } from 'node:net';
import type { AgentConfig } from '../infrastructure/config';
import type { TmuxPort } from '../ports/tmux-port';
import type { RecentStorePort } from '../ports/recent-store-port';
import type { ProjectListerPort } from '../ports/project-lister-port';
import type { FileReaderPort } from '../ports/file-reader-port';
import type { PathResolver } from '../ports/path-resolver';
import type { DirectoryChecker } from '../ports/directory-checker';
import type { Clock } from '../ports/clock';
import type { IdGenerator } from '../ports/id-generator';
import type { PtyPort } from '../ports/pty-port';
import type { StatusStorePort } from '../ports/status-store-port';
import type { RepoRemotePort } from '../ports/repo-remote-port';
import type { ClaudeSessionsPort } from '../ports/claude-sessions-port';
import type { TranscriptsPort } from '../ports/transcripts-port';
import type { FileWriterPort } from '../ports/file-writer-port';
import type { BrowserDiscoveryPort } from '../ports/browser-discovery-port';
import type { BrowserCommandPort } from '../ports/browser-command-port';
import type { ConnectUpstream } from '../ports/browser-stream-port';
import type { HiddenFoldersPort } from '../ports/hidden-folders-port';
import type { LaunchersPort } from '../ports/launchers-port';
import type { KeytermsPort } from '../ports/keyterms-port';
import type { DictationKeysPort, DictationKeysWriter } from '../ports/dictation-keys-port';
import type { ClientLogPort } from '../ports/client-log-port';
import type { WorkspaceLogPort, WorkspaceLogReader } from '../ports/workspace-log-port';
import type { ParkedStorePort } from '../ports/parked-store-port';
import { unparkWorkspace } from '../application/unpark-workspace';
import { collectClosedBox, finishClose, retireWorkspace } from '../application/retire-workspace';
import type { LiveSnapshotPort } from '../ports/live-snapshot-port';
import type { ProcessScopePort } from '../ports/process-scope-port';
import type { SystemStatsPort } from '../ports/system-stats-port';
import { trackLiveWorkspaces } from '../application/track-live-workspaces';
import { AGENT_FEATURES, type Workspace } from '@tarfa/contracts';
import { ConnectionHandler } from './connection-handler';
import { ViewerRegistry } from './viewer-registry';
import { applyHookEvent, markSent } from '../application/apply-hook-event';
import { LastReplies } from '../application/last-replies';
import { sessionOfCodexThread } from '../application/agent-message';
import { leadNote } from '../application/lead-note';
import { sendFromBox, sendMessage, speaksAsLead, type SendMessageDeps } from '../application/send-message';
import type { BoxChannels, BoxChannelsDeps } from '../application/box-channels';
import { BoxGrantRequests, type BoxGrantsPort, type GrantRequestLogPort } from '../application/box-grant-requests';
import { setStageFromCli } from '../application/set-stage';
import type { StageConfigPort } from '../ports/stage-config-port';
import type { ProjectIdentityPort } from '../ports/project-identity-port';
import type { MessageDelivery } from '../ports/message-delivery-port';
import type { MessageLog } from '../ports/message-log-port';
import type { ProcessAncestry } from '../ports/process-ancestry-port';
import { expireHeldTurns } from '../application/expire-held-turns';
import { applyProgramStatus } from '../application/apply-program-status';
import type { HookEventLogPort } from '../ports/hook-event-log-port';
import type { BoxBackend } from '../ports/box-backend-port';
import { listWorkspaces } from '../application/list-workspaces';
import { isHiddenPath } from '../application/is-hidden-path';
import { closeWorkspaceBrowserSessions } from '../application/close-workspace-browsers';
import { reapWorkspaceScope } from '../application/reap-workspace-scope';
import { OpenRequests, type OpenRequest } from '../application/open-requests';
import { openUrl } from '../application/open-url';

export interface WsServerDeps {
  config: AgentConfig;
  // The secret `POST /hooks` takes (`~/.tarfa/token`, written for tarfa-hook.sh at startup).
  // Without it, no hook is accepted.
  hookToken?: string;
  tmux: TmuxPort;
  recent: RecentStorePort;
  lister: ProjectListerPort;
  reader: FileReaderPort;
  resolvePath: PathResolver;
  isDirectory: DirectoryChecker;
  clock: Clock;
  ids: IdGenerator;
  pty: PtyPort;
  status: StatusStorePort;
  writer: FileWriterPort;
  browserDiscovery: BrowserDiscoveryPort;
  browserCommands: BrowserCommandPort;
  hiddenFolders: HiddenFoldersPort;
  launchers: LaunchersPort;
  detectInstalled: (names: string[]) => Promise<string[]>;
  keyterms: KeytermsPort;
  dictationKeys?: DictationKeysPort & DictationKeysWriter;
  clientLog: ClientLogPort;
  // Optional: where every hook event and its decision is recorded (applyHookEvent).
  hookEventLog?: HookEventLogPort;
  // What `POST /message` (tarfa send) needs. Without it the route is not served.
  messaging?: { ancestry: ProcessAncestry; delivery: MessageDelivery; log: MessageLog };
  // The stage list (the same for every project). `POST /stage` (tarfa stage) is served with `messaging` and this.
  stageConfig?: StageConfigPort;
  projectIdentity?: ProjectIdentityPort;
  // Advertised to phones (`boxes`) only when the box VM was up when the server started.
  boxes?: BoxBackend;
  // Builds the readers of each boxed workspace's box channel (its hooks and `tarfa send`), handed
  // the server's own hook and send paths. Without it a boxed workspace reports nothing.
  boxChannels?: (handlers: Pick<BoxChannelsDeps, 'onHook' | 'onSend' | 'onGrant'>) => Pick<BoxChannels, 'reconcile' | 'stop'>;
  /** A box's grants on this host and where requests for them are kept: with box channels, boxes can ask for one and a phone decides. */
  boxGrants?: { grants: BoxGrantsPort; log: GrantRequestLogPort };
  workspaceLog: WorkspaceLogPort;
  workspaceLogReader?: WorkspaceLogReader;
  parked: ParkedStorePort;
  // Optional: where the live workspaces are snapshotted so those lost with their tmux server
  // come back parked (trackLiveWorkspaces). Without it nothing is recovered.
  liveSnapshot?: LiveSnapshotPort;
  connectUpstream: ConnectUpstream;
  repoRemote?: RepoRemotePort;
  claudeSessions?: ClaudeSessionsPort;
  // Claude Code's transcripts: where a reply is read back after an agent restart forgot it.
  transcripts?: TranscriptsPort;
  scopes?: ProcessScopePort;
  claudeVoice?: Pick<ClaudeVoice, 'start' | 'available'>;
  voiceCall?: Pick<VoiceCall, 'start'>;
  // Absent on a platform with no collector: the agent then never sends `stats` and the
  // PWA shows no load strip for this machine.
  systemStats?: SystemStatsPort;
  titlePollMs?: number;
  statsPollMs?: number;
  // Called once each poll tick has finished, so a test can wait for ticks instead of time.
  onPollTick?: () => void;
  tickDeadlineMs?: number;
}

const DEFAULT_TITLE_POLL_MS = 2000;
// A tick still running after this is taken as hung (tmux and agent-browser calls carry no timeout
// of their own), and the next one may start: polling must not stop for good behind one call. A
// tick merely that slow can then overlap the next again, a price worth paying at this length.
const DEFAULT_TICK_DEADLINE_MS = 30_000;
// Load readings are ambient information, not a signal anyone acts on within seconds, so
// they run on their own slower interval rather than riding the title poll.
const DEFAULT_STATS_POLL_MS = 5000;
// How long an explicit close keeps the poll from taking a still-listed workspace back.
const CLOSING_MS = 10_000;

// This listener takes Claude Code's hooks (and `tarfa unpark`/`tarfa send`), from this machine
// only, so it is bound to loopback whatever the environment says. Phones reach the phone port.
const LOOPBACK = '127.0.0.1';

// A hook event is a few kilobytes of JSON (Claude Code's hook input, no transcript); a body past
// this is refused rather than buffered.
export const HOOK_BODY_MAX_BYTES = 1024 * 1024;

export class WsServer {
  private http: Server | null = null;
  private readonly registry = new ViewerRegistry();
  // Separate registry for browser viewers: keys are session names, which could collide
  // with the terminal registry's workspace ids (sessions are named after workspaces).
  private readonly browserViewers = new ViewerRegistry();
  private readonly handlers = new Set<ConnectionHandler>();
  private readonly phoneClients = new Set<NoiseClientConnection>();
  private titlePoll: ReturnType<typeof setInterval> | null = null;
  private tickRunning = false;
  private statsPoll: ReturnType<typeof setInterval> | null = null;
  private boxesAvailable = false;
  private channels: Pick<BoxChannels, 'reconcile' | 'stop'> | undefined;
  private grantRequests: BoxGrantRequests | undefined;
  private channelRounds = 0;
  private channelRoundApplied = 0;
  private readonly lastWorkspaces = new Map<string, Workspace>();
  // Workspaces an explicit close has forgotten while tmux may still list them (the kill is async),
  // with when the mark lapses: pollTitles must not take them back meanwhile. Dropped once tmux no
  // longer lists them, or after CLOSING_MS, so a kill that never lands cannot hide one for good.
  private readonly closing = new Map<string, number>();
  private lastBrowserNames = new Set<string>();
  // Sessions parked on background work or on a peer session's reply, so the idle notification
  // that follows their Stop can be told apart from a genuine one. In-memory on purpose — see
  // applyHookEvent.
  private readonly deferred = new Set<string>();
  // Sessions whose needs-feedback the phone dismissed, so the idle prompt of that same turn does
  // not bring it back. Kept apart from `deferred`, which also holds back an OSC turn end: a
  // dismissal must never hide the next turn's. In-memory, like `deferred`.
  private readonly dismissed = new Set<string>();
  // Sessions whose last main-loop tool call was SendMessage — see applyHookEvent. Kept in the
  // status store rather than here, so it survives a restart and `tarfa ls` can read it.
  private readonly messagedLast = {
    has: (id: string) => this.deps.status.getMessagedLast(id),
    add: (id: string) => this.deps.status.setMessagedLast(id, true),
    delete: (id: string) => this.deps.status.setMessagedLast(id, false),
  };
  // Sessions that ran tarfa send inside their current tool call — see markSent.
  private readonly sentDuringTool = new Set<string>();
  // Sessions whose turn is over while held `working`, in the status store too — see applyHookEvent.
  private readonly turnEnded = {
    has: (id: string) => this.deps.status.getTurnEnded(id),
    add: (id: string) => this.deps.status.setTurnEnded(id, true),
    delete: (id: string) => this.deps.status.setTurnEnded(id, false),
  };
  // Codex sessions with a question waiting on the user — see applyHookEvent.
  private readonly questionPending = new Set<string>();
  // Sessions whose needs-feedback an OSC 7501 turn end set — see applyProgramStatus. In-memory:
  // losing it costs one race won by needs-feedback, never a hidden prompt.
  private readonly oscTurnEnded = new Set<string>();
  // Hooks posted by Codex thread, applied one after another in arrival order.
  private threadHooks: Promise<void> = Promise.resolve();
  private readonly lastReplies = new LastReplies();
  private readonly openRequests = new OpenRequests();
  // The panes showing a question or menu at the last poll.
  private asking = new Set<string>();
  // The last OSC 7501 record seen per pane, so only a change is applied (applyProgramStatus).
  private readonly programSeen = new Map<string, string>();

  // Workspaces closed in the last CLOSING_MS: trackLive must not log them as `exited` from a
  // snapshot it read before forgetWorkspace removed them. (A park needs no mark: its record is
  // written before the kill.) Unlike `closing`, it outlasts the kill.
  private readonly closed = new Map<string, number>();

  constructor(private readonly deps: WsServerDeps) {}

  // Removes and returns the last-known snapshot for a workspace id, if the poll has ever
  // observed it. Used by ConnectionHandler on an explicit close, both to build the log
  // entry (the session is about to be killed and tmux won't be able to answer afterward)
  // and to keep the disappearance poll from separately logging it as `exited`. The tmux kill
  // is async, so a poll tick in that gap still lists the session: `closing` keeps the poll
  // from taking it back, which would log a duplicate `exited` once the kill lands. Only a close
  // sets it: a park also forgets the workspace, but its parked record keeps it listed and an
  // unpark brings the same id back, which the poll must go on following.
  forgetWorkspace(id: string, closing = false): Workspace | undefined {
    const workspace = this.lastWorkspaces.get(id);
    this.lastWorkspaces.delete(id);
    if (closing) {
      this.closing.set(id, this.deps.clock.now() + CLOSING_MS);
      this.closed.set(id, this.deps.clock.now() + CLOSING_MS);
    }
    // A closed workspace must not come back parked if the tmux server dies before the next tick.
    void this.deps.liveSnapshot?.remove(id).catch(() => undefined);
    return workspace;
  }

  // Called once a workspace has stopped and its close is logged. Ids are reused, so nothing
  // keyed by this one may reach the next workspace that takes it: a stale `parked` status, an
  // old Claude session id that unpark would resume, a deferral that would hide a "Needs you".
  dropWorkspaceState(id: string): void {
    // A close calls this once its kill has landed; the mark would hide a new workspace that
    // takes the id from the poll for up to CLOSING_MS.
    this.closing.delete(id);
    this.deps.status.forget(id);
    this.deferred.delete(id);
    this.dismissed.delete(id);
    this.questionPending.delete(id);
    this.sentDuringTool.delete(id);
    this.oscTurnEnded.delete(id);
    this.programSeen.delete(id);
    this.lastReplies.forget(id);
    this.openRequests.forget(id);
  }

  // pollTitles logs and drops a workspace it saw go, but it runs only while a phone is connected
  // and never follows a hidden folder. This drops the rest, so an exited workspace's number is
  // free again without an agent restart. The ids are read before tmux is listed: an entry a hook
  // writes in between belongs to a session that already exists.
  private async dropGoneWorkspaces(): Promise<void> {
    const known = new Set([...this.deps.status.ids(), ...this.deferred, ...this.dismissed, ...this.questionPending, ...this.oscTurnEnded]);
    if (known.size === 0) return;
    let present: Set<string>;
    try {
      const sessions = await this.deps.tmux.listSessions(this.deps.config.sessionPrefix);
      const parked = await this.deps.parked.list();
      present = new Set([...sessions.map((s) => s.name), ...parked.map((p) => p.id)]);
    } catch {
      return;
    }
    for (const id of known) {
      // Still owed its `exited` entry, which pollTitles writes once a phone is back.
      if (!present.has(id) && !this.lastWorkspaces.has(id)) this.dropWorkspaceState(id);
    }
  }

  // A device was just enrolled: every phone connected here hears of it, except that device.
  broadcastDeviceEnrolled(device: { id: string; name: string; at: string; x25519?: string }): void {
    for (const handler of this.handlers) handler.pushDeviceEnrolled(device);
  }

  // Pushes a `closed` message to every connected device — used when a workspace is closed
  // explicitly, so devices other than the requester learn about it immediately instead of
  // waiting for the next title-poll tick (which no longer fires it for this id, since
  // forgetWorkspace already removed it from the tracking map before the poll runs).
  broadcastClosed(id: string): void {
    for (const handler of this.handlers) {
      handler.pushClosed(id);
    }
  }

  // Samples the machine's load and pushes it to every connected device. Skipped entirely
  // while nobody is watching, and best-effort throughout: the interval is fire-and-forget,
  // so a rejection here would be both silent and permanent.
  private async pollStats(): Promise<void> {
    if (this.handlers.size === 0) return;
    let stats;
    try {
      stats = await this.deps.systemStats?.read();
    } catch {
      return;
    }
    if (!stats) return;
    for (const handler of this.handlers) {
      handler.pushStats(stats);
    }
  }

  async start(): Promise<void> {
    if (this.http) {
      throw new Error('server already started');
    }
    this.boxesAvailable = (await this.deps.boxes?.available()) ?? false;
    this.deps.status.onChange((workspaceId) => {
      void this.broadcastWorkspace(workspaceId);
    });
    const boxGrants = this.deps.boxGrants;
    const delivery = this.deps.messaging?.delivery;
    this.grantRequests =
      boxGrants && delivery && this.deps.boxChannels
        ? new BoxGrantRequests({
            ...boxGrants,
            now: () => new Date(),
            newId: () => randomBytes(8).toString('hex'),
            onChange: () => this.broadcastGrantRequests(),
            tell: async (session, box, text) => {
              const sent = await delivery.deliver({ id: session, from: 'tarfa-host', cli: 'claude', command: '', box }, `[Tarfa grant decision — from the host]\n---\n${text}`);
              if (!sent.ok) throw new Error(sent.reason);
            },
          })
        : undefined;
    // Claude's own hooks call tarfa-hook.sh with no agent argument, so a box's hooks carry none either.
    this.channels = this.deps.boxChannels?.({
      onHook: (session, event, claude) => this.applyHook(session, event, claude, undefined),
      onSend: async (session, box, req) => {
        if (!this.deps.messaging) return 'refused: messaging is off on this agent';
        const { delivery, log } = this.deps.messaging;
        const sent = await sendFromBox({ ...this.messagingDeps(), delivery, log }, { session, box, ...req });
        return sent.result === 'delivered' ? 'delivered' : `refused: ${sent.reason}`;
      },
      onGrant: async (session, box, req) => this.grantRequests?.ask(session, box, req) ?? 'refused: grants are off on this agent',
    });
    this.titlePoll = setInterval(() => void this.pollTick(), this.deps.titlePollMs ?? DEFAULT_TITLE_POLL_MS);
    this.titlePoll.unref?.();
    if (this.deps.systemStats) {
      this.statsPoll = setInterval(() => {
        void this.pollStats();
      }, this.deps.statsPollMs ?? DEFAULT_STATS_POLL_MS);
      this.statsPoll.unref?.();
    }
    return new Promise((resolve, reject) => {
      const http = createServer((req, res) => {
        this.handleHttp(req, res);
      });
      this.http = http;
      http.on('error', (err) => {
        this.http = null;
        reject(err);
      });
      http.listen(this.deps.config.port, LOOPBACK, () => {
        resolve();
      });
    });
  }

  // A socket a phone opened on the phone port, served only through the end-to-end Noise session
  // keyed by the agent's static X25519 key.
  acceptPhoneSocket(socket: FrameSocket, staticPrivate: Uint8Array, options: NoiseClientConnectionOptions): void {
    const extra = [
      ...(this.deps.stageConfig ? [AGENT_FEATURES.stages] : []),
      ...(this.deps.projectIdentity ? [AGENT_FEATURES.projectColors] : []),
      ...(this.boxesAvailable ? [AGENT_FEATURES.boxes] : []),
      ...(this.deps.voiceCall ? [AGENT_FEATURES.voiceCall] : []),
      ...(this.grantRequests ? [AGENT_FEATURES.boxGrants] : []),
    ];
    const features = extra.length > 0 ? { features: [...(options.features ?? FEATURES), ...extra] } : {};
    const conn = new NoiseClientConnection(socket, staticPrivate, { ...options, ...features });
    this.phoneClients.add(conn);
    conn.onClose(() => this.phoneClients.delete(conn));
    this.accept(conn);
  }

  // Closes the phone sessions of devices that have since been revoked. Only revocation closes a
  // live session: a device that is merely unknown here may be one whose enrolment is still being
  // written.
  refuseRevokedDevices(isRevoked: (x25519: string) => boolean): void {
    for (const conn of this.phoneClients) {
      if (conn.device && isRevoked(conn.device)) conn.refuse('device revoked');
    }
  }

  // Serves one client connection. In production every one is a phone's Noise session
  // (acceptPhoneSocket); tests hand in their own.
  accept(conn: ClientConnection): void {
    const handler = new ConnectionHandler(conn, {
      ...this.deps,
      registry: this.registry,
      browserViewers: this.browserViewers,
      forgetWorkspace: (id: string, closing?: boolean) => this.forgetWorkspace(id, closing),
      dropWorkspaceState: (id: string) => this.dropWorkspaceState(id),
      broadcastClosed: (id: string) => this.broadcastClosed(id),
      messagedLast: this.messagedLast,
      dismiss: (id: string) => this.dismissed.add(id),
      // The mark flips with the status often unchanged, so onChange alone would push nothing.
      holdTurn: (id: string, held: boolean) => {
        const was = this.turnEnded.has(id);
        // A pick of Waiting again starts the hold limit over.
        this.turnEnded.delete(id);
        if (held) this.turnEnded.add(id);
        if (was !== held) void this.broadcastWorkspace(id).catch(() => undefined);
      },
      lastReplies: this.lastReplies,
      openRequests: this.openRequests,
      grantRequests: this.grantRequests,
    });
    this.handlers.add(handler);
    conn.onClose(() => {
      this.handlers.delete(handler);
    });
  }

  // Six routes, all behind the hooks secret: `/hooks` for Claude Code's hook events; `/unpark` for
  // `tarfa unpark` and `/close` for `tarfa close`, which must go through the agent because it holds
  // status.json in memory, writes parked.json itself and tells the phones; and `/message` for
  // `tarfa send`, whose marks live here too; `/open` for tarfa-open.sh, a workspace's BROWSER; and
  // `/stage` for `tarfa stage`, served with a stage config.
  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const routes = this.deps.messaging ? ['/hooks', '/unpark', '/close', '/message', '/open'] : ['/hooks', '/unpark', '/close'];
    if (this.deps.messaging && this.deps.stageConfig) routes.push('/stage');
    if (req.method !== 'POST' || !routes.includes(req.url ?? '')) {
      res.writeHead(404).end();
      return;
    }
    const route = req.url;
    const token = this.deps.hookToken;
    const authorization = req.headers.authorization ?? '';
    if (!token || !constantTimeEqual(authorization, `Bearer ${token}`)) {
      res.writeHead(401).end();
      return;
    }
    let bytes = 0;
    let refused = false;
    // Joined only at the end: decoding chunk by chunk breaks a character split across two.
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      if (refused) return;
      bytes += chunk.length;
      if (bytes > HOOK_BODY_MAX_BYTES) {
        refused = true;
        res.writeHead(413, { connection: 'close' }).end();
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (refused) return;
      const body = Buffer.concat(chunks).toString('utf8');
      if (route === '/unpark') {
        void this.handleUnpark(body, res);
        return;
      }
      if (route === '/close') {
        void this.handleClose(body, res);
        return;
      }
      if (route === '/message') {
        void this.handleMessage(body, res);
        return;
      }
      if (route === '/open') {
        void this.handleOpen(body, res);
        return;
      }
      if (route === '/stage') {
        void this.handleStage(body, res);
        return;
      }
      try {
        const parsed: unknown = JSON.parse(body);
        const { sessionName, pane, thread, event, claude, agent } = parsed as {
          sessionName?: unknown;
          pane?: unknown;
          thread?: unknown;
          event?: unknown;
          claude?: unknown;
          agent?: unknown;
        };
        if (typeof event !== 'string') {
          res.writeHead(400).end();
          return;
        }
        if (typeof sessionName === 'string') {
          this.applyHook(sessionName, event, claude, agent);
          if (event === 'UserPromptSubmit' && agent === undefined && typeof pane === 'string') {
            void this.answerPrompt(sessionName, pane, res);
            return;
          }
          res.writeHead(204).end();
          return;
        }
        if (typeof thread !== 'string') {
          res.writeHead(400).end();
          return;
        }
        if (agent !== 'codex') {
          res.writeHead(204).end();
          return;
        }
        // Each lookup awaits tmux, so unchained a later hook could land before an earlier one.
        this.threadHooks = this.threadHooks.then(() => this.applyHookByThread(thread, event, claude, agent, res));
      } catch {
        res.writeHead(400).end();
      }
    });
  }

  // tarfa-hook.sh prints the body, which Claude Code adds to the prompt's context.
  private async answerPrompt(sessionName: string, pane: string, res: ServerResponse): Promise<void> {
    const { tmux, parked, status } = this.deps;
    const lead = await speaksAsLead({ tmux, parked, isLead: (id) => status.getLead(id) }, sessionName, { pane }).catch(() => false);
    if (lead) res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(leadNote(sessionName));
    else res.writeHead(204).end();
  }

  // Codex under its daemon runs hooks outside every pane, so tarfa-hook.sh names the thread
  // instead; one no workspace recorded is dropped.
  private async applyHookByThread(thread: string, event: string, claude: unknown, agent: unknown, res: ServerResponse): Promise<void> {
    try {
      const session = sessionOfCodexThread(await this.deps.tmux.listSessions(this.deps.config.sessionPrefix), thread);
      if (session) this.applyHook(session.name, event, claude, agent);
      res.writeHead(204).end();
    } catch {
      res.writeHead(500).end();
    }
  }

  private applyHook(sessionName: string, event: string, claude: unknown, agent: unknown): void {
    const statusBefore = this.deps.status.get(sessionName);
    const messagedBefore = this.messagedLast.has(sessionName);
    const endedBefore = this.turnEnded.has(sessionName);
    this.lastReplies.record(sessionName, event, claude);
    applyHookEvent(
      {
        store: this.deps.status,
        deferred: this.deferred,
        dismissed: this.dismissed,
        turnEnded: this.turnEnded,
        messagedLast: this.messagedLast,
        sentDuringTool: this.sentDuringTool,
        questionPending: this.questionPending,
        oscTurnEnded: this.oscTurnEnded,
        log: this.deps.hookEventLog,
      },
      { sessionName, event, claude, agent: typeof agent === 'string' ? agent : undefined },
    );
    // The marks drive `waitingOn` and `turnEnded`, and they flip with the status unchanged, so
    // onChange (which already pushed any status change) said nothing.
    const markFlipped =
      this.messagedLast.has(sessionName) !== messagedBefore ||
      this.turnEnded.has(sessionName) !== endedBefore;
    if (markFlipped && this.deps.status.get(sessionName) === statusBefore) {
      void this.broadcastWorkspace(sessionName).catch(() => undefined);
    }
  }

  private async handleUnpark(body: string, res: ServerResponse): Promise<void> {
    let id: unknown;
    try {
      id = (JSON.parse(body) as { id?: unknown }).id;
    } catch {
      id = undefined;
    }
    if (typeof id !== 'string' || id === '') {
      res.writeHead(400).end();
      return;
    }
    try {
      const { parked, tmux, isDirectory, status, boxes } = this.deps;
      const result = await unparkWorkspace({ parked, tmux, isDirectory, status, ...(boxes ? { boxes } : {}) }, id);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result }));
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: (err as Error).message }));
    }
  }

  private async handleClose(body: string, res: ServerResponse): Promise<void> {
    let id: unknown;
    try {
      id = (JSON.parse(body) as { id?: unknown }).id;
    } catch {
      id = undefined;
    }
    if (typeof id !== 'string' || id === '') {
      res.writeHead(400).end();
      return;
    }
    const json = (status: number, answer: unknown) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
    try {
      const { tmux, parked, config } = this.deps;
      // listSessions leaves out the sessions Tarfa did not make, whatever they are called.
      const known = (await tmux.listSessions(config.sessionPrefix)).some((s) => s.name === id) || (await parked.get(id));
      if (!known) {
        json(200, { result: 'no-such-workspace' });
        return;
      }
      const retired = await retireWorkspace(
        {
          ...this.deps,
          forgetWorkspace: (workspace, closing) => this.forgetWorkspace(workspace, closing),
          dropWorkspaceState: (workspace) => this.dropWorkspaceState(workspace),
          snapshot: async (workspace) =>
            (
              await listWorkspaces({
                tmux,
                machineId: config.machineId,
                sessionPrefix: config.sessionPrefix,
                status: this.deps.status,
                messagedLast: this.messagedLast,
              })
            ).find((w) => w.id === workspace),
        },
        id,
      );
      this.broadcastClosed(id);
      // `tarfa close` prints what became of the box, so this answer waits for the collect; the
      // phone's close does not (ConnectionHandler). As in finishClose, the scope is reaped before
      // the collect: an attach loop that outlived the kill would retry into a box being removed.
      if (retired.box) await reapWorkspaceScope(this.deps, retired.scope);
      void finishClose(this.deps, id, { scope: retired.box ? null : retired.scope });
      const box = retired.box ? await collectClosedBox(this.deps, retired.box) : undefined;
      json(200, { result: 'closed', ...(box ? { box } : {}) });
    } catch (err) {
      json(500, { error: (err as Error).message });
    }
  }

  pendingOpen(workspaceId: string): OpenRequest | undefined {
    return this.openRequests.get(workspaceId);
  }

  private async handleOpen(body: string, res: ServerResponse): Promise<void> {
    let req: { pane?: unknown; pid?: unknown; url?: unknown; codexThread?: unknown } | null;
    try {
      req = JSON.parse(body) as typeof req;
    } catch {
      req = null;
    }
    const { pane, pid, url, codexThread } = req ?? {};
    if (typeof pane !== 'string' || !Number.isInteger(pid) || typeof url !== 'string' || (codexThread !== undefined && typeof codexThread !== 'string')) {
      res.writeHead(400).end();
      return;
    }
    try {
      const result = await openUrl(
        {
          tmux: this.deps.tmux,
          ancestry: this.deps.messaging!.ancestry,
          sessionPrefix: this.deps.config.sessionPrefix,
          requests: this.openRequests,
          push: (workspaceId, request) => {
            for (const handler of this.handlers) handler.pushOpenUrl(workspaceId, request);
          },
        },
        { pane, pid: pid as number, url, ...(codexThread !== undefined ? { codexThread } : {}) },
      );
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
    } catch {
      res.writeHead(500).end();
    }
  }

  private async handleStage(body: string, res: ServerResponse): Promise<void> {
    let req: { pane?: unknown; pid?: unknown; stage?: unknown; codexThread?: unknown } | null;
    try {
      req = JSON.parse(body) as typeof req;
    } catch {
      req = null;
    }
    const { pane, pid, stage, codexThread } = req ?? {};
    if (
      typeof pane !== 'string' ||
      !Number.isInteger(pid) ||
      typeof stage !== 'string' ||
      (codexThread !== undefined && typeof codexThread !== 'string')
    ) {
      res.writeHead(400).end();
      return;
    }
    try {
      const result = await setStageFromCli(
        {
          tmux: this.deps.tmux,
          ancestry: this.deps.messaging!.ancestry,
          sessionPrefix: this.deps.config.sessionPrefix,
          stageConfig: this.deps.stageConfig!,
          status: this.deps.status,
          onStaged: (id) => void this.broadcastWorkspace(id).catch(() => undefined),
        },
        { pane, pid: pid as number, stage, ...(codexThread !== undefined ? { codexThread } : {}) },
      );
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: (err as Error).message }));
    }
  }

  private async handleMessage(body: string, res: ServerResponse): Promise<void> {
    let req: { pane?: unknown; pid?: unknown; to?: unknown; body?: unknown; codexThread?: unknown } | null;
    try {
      req = JSON.parse(body) as typeof req;
    } catch {
      req = null;
    }
    const { pane, pid, to, body: text, codexThread } = req ?? {};
    if (
      typeof pane !== 'string' ||
      !Number.isInteger(pid) ||
      typeof to !== 'string' ||
      typeof text !== 'string' ||
      (codexThread !== undefined && typeof codexThread !== 'string')
    ) {
      res.writeHead(400).end();
      return;
    }
    try {
      const { ancestry, delivery, log } = this.deps.messaging!;
      const result = await sendMessage(
        { ...this.messagingDeps(), ancestry, delivery, log },
        { pane, pid: pid as number, to, body: text, ...(codexThread !== undefined ? { codexThread } : {}) },
      );
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: (err as Error).message }));
    }
  }

  private messagingDeps(): Omit<SendMessageDeps, 'ancestry' | 'delivery' | 'log'> {
    return {
      tmux: this.deps.tmux,
      parked: this.deps.parked,
      machineId: this.deps.config.machineId,
      sessionPrefix: this.deps.config.sessionPrefix,
      now: () => this.deps.clock.now(),
      isLead: (id) => this.deps.status.getLead(id),
      onSent: (senderId) => {
        markSent({ sentDuringTool: this.sentDuringTool, messagedLast: this.messagedLast }, senderId);
        void this.broadcastWorkspace(senderId).catch(() => undefined);
      },
    };
  }

  // A tick slower than the interval skips the next one rather than running beside it: a tick
  // that read tmux before a session went and finished after a newer one saw it gone would take
  // the workspace back, and it would be pushed closed and logged `exited` twice.
  private async pollTick(): Promise<void> {
    if (this.tickRunning) return;
    this.tickRunning = true;
    // Outside the deadline race: a reader's start awaits the box VM, which must not hold the tick.
    void this.reconcileBoxChannels();
    // The store's onChange pushes each row it moves. A throw (status.json unwritable) must not
    // reject the tick, which would leave `tickRunning` set and every later tick skipped.
    try {
      expireHeldTurns(
        {
          store: this.deps.status,
          deferred: this.deferred,
          dismissed: this.dismissed,
          turnEnded: this.turnEnded,
          messagedLast: this.messagedLast,
          questionPending: this.questionPending,
          log: this.deps.hookEventLog,
        },
        this.deps.clock.now(),
      );
    } catch {
      // Best-effort, like the polls below.
    }
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all([
          // Tracked first, so a workspace lost with its tmux server is already parked when the
          // title poll looks for it, rather than logged and pushed as closed.
          this.trackLive()
            .then(() => this.pollTitles())
            .then(() => this.dropGoneWorkspaces()),
          this.pollProgramStatus(),
          this.pollBrowserSessions(),
        ]),
        new Promise<void>((resolve) => {
          deadline = setTimeout(resolve, this.deps.tickDeadlineMs ?? DEFAULT_TICK_DEADLINE_MS);
          deadline.unref?.();
        }),
      ]);
    } catch {
      // Each poll is best-effort on its own; nothing here may reject the interval.
    } finally {
      clearTimeout(deadline);
      this.tickRunning = false;
    }
    this.deps.onPollTick?.();
  }

  private broadcastGrantRequests(): void {
    const requests = this.grantRequests?.list() ?? [];
    for (const handler of this.handlers) handler.pushGrantRequests(requests);
  }

  // A failed listing skips the round: reconciling an empty list would stop every reader and
  // forget its offset. Rounds are not awaited, so a listing older than one already applied is
  // dropped rather than undoing it.
  private async reconcileBoxChannels(): Promise<void> {
    if (!this.channels) return;
    const round = ++this.channelRounds;
    try {
      const sessions = await this.deps.tmux.listSessions(this.deps.config.sessionPrefix);
      if (round < this.channelRoundApplied) return;
      this.channelRoundApplied = round;
      this.grantRequests?.prune(new Set(sessions.filter((s) => s.box !== undefined).map((s) => s.name)));
      await this.channels?.reconcile(sessions);
    } catch {
      // Best-effort, like the tick.
    }
  }

  // The second status source beside the hooks, from a tmux patched to keep each pane's OSC 7501
  // status; a stock tmux reports none and this changes nothing. Runs whether or not a client is
  // connected: a stale `working` matters most when nobody is watching. Best-effort, like the tick.
  private async pollProgramStatus(): Promise<void> {
    let sessions;
    try {
      sessions = await this.deps.tmux.listSessions(this.deps.config.sessionPrefix);
    } catch {
      return;
    }
    applyProgramStatus(
      {
        store: this.deps.status,
        deferred: this.deferred,
        dismissed: this.dismissed,
        turnEnded: this.turnEnded,
        messagedLast: this.messagedLast,
        questionPending: this.questionPending,
        seen: this.programSeen,
        oscTurnEnded: this.oscTurnEnded,
        log: this.deps.hookEventLog,
      },
      sessions,
    );
    // `asking` can flip with the status unchanged (a question after a permission prompt, or
    // Esc out of one), so a flip is pushed here; the phone keeps Claude voice off meanwhile.
    const asking = new Set(sessions.filter((s) => s.program?.state === 'blocked').map((s) => s.name));
    const askingFlipped = [...asking, ...this.asking].filter((name) => asking.has(name) !== this.asking.has(name));
    this.asking = asking;
    for (const name of askingFlipped) {
      if (asking.has(name)) {
        for (const handler of this.handlers) handler.stopVoiceIn(name, 'Dictation stopped: Claude asked a question');
      }
      void this.broadcastWorkspace(name).catch(() => undefined);
    }
  }

  // Runs whether or not a client is connected: the snapshot must be current when the server dies.
  // Best-effort, as the interval is fire-and-forget.
  private async trackLive(): Promise<void> {
    if (!this.deps.liveSnapshot) return;
    try {
      await trackLiveWorkspaces({
        tmux: this.deps.tmux,
        snapshot: this.deps.liveSnapshot,
        parked: this.deps.parked,
        status: this.deps.status,
        workspaceLog: this.deps.workspaceLog,
        clock: this.deps.clock,
        machineId: this.deps.config.machineId,
        sessionPrefix: this.deps.config.sessionPrefix,
        justClosed: (id) => (this.closed.get(id) ?? 0) > this.deps.clock.now(),
      });
    } catch {
      return;
    }
    const now = this.deps.clock.now();
    for (const [id, until] of this.closed) if (now >= until) this.closed.delete(id);
  }

  // Detects pane-title renames (which have no hook) and pushes the new name, and detects
  // sessions that have disappeared (the inner process exited and tmux destroyed the session)
  // and pushes a `closed` so the workspace stops lingering as a ghost in connected clients.
  // The first sighting of a session only records its name; later changes broadcast.
  private async pollTitles(): Promise<void> {
    if (this.handlers.size === 0) return;
    let workspaces;
    try {
      workspaces = await listWorkspaces({
        tmux: this.deps.tmux,
        machineId: this.deps.config.machineId,
        sessionPrefix: this.deps.config.sessionPrefix,
        status: this.deps.status,
        repoRemote: this.deps.repoRemote,
        claudeSessions: this.deps.claudeSessions,
        parked: this.deps.parked,
        messagedLast: this.messagedLast,
        stageConfig: this.deps.stageConfig,
        projectIdentity: this.deps.projectIdentity,
      });
    } catch {
      return;
    }
    const hidden = await this.deps.hiddenFolders.list();
    const present = new Set<string>();
    const listed = new Set(workspaces.map((w) => w.id));
    const now = this.deps.clock.now();
    for (const [id, until] of this.closing) {
      if (!listed.has(id) || now >= until) this.closing.delete(id);
    }
    for (const workspace of workspaces) {
      if (isHiddenPath(workspace.projectPath, hidden) || this.closing.has(workspace.id)) continue;
      present.add(workspace.id);
      const previous = this.lastWorkspaces.get(workspace.id);
      this.lastWorkspaces.set(workspace.id, workspace);
      if (previous !== undefined && previous.name !== workspace.name) {
        for (const handler of this.handlers) {
          handler.pushWorkspaceUpdated(workspace);
        }
      }
    }
    for (const id of this.lastWorkspaces.keys()) {
      if (!present.has(id)) {
        this.lastWorkspaces.delete(id);
        for (const handler of this.handlers) {
          handler.pushClosed(id);
        }
        // trackLive logs the exit: it runs with no phone connected too.
        this.dropWorkspaceState(id);
        // The inner process exited and tmux destroyed the session without a Tarfa `close`
        // message, so the connection-handler cascade never ran — close the workspace's
        // orphaned browser sessions here. Best-effort (never throws), and not awaited: it waits
        // on a Chrome shutdown, which would hold up the next tick. A later pollBrowserSessions
        // broadcasts the shrunken set.
        void closeWorkspaceBrowserSessions(
          { discovery: this.deps.browserDiscovery, commands: this.deps.browserCommands },
          id,
        );
      }
    }
  }

  // The agent only answers `list` with browserSessions, so a session started outside that
  // request/reply cycle (the CLI, another device's start button) would stay invisible until
  // a reconnect. This piggybacks on the title poll: when the live set of session names
  // changes, push the fresh list to every connected client. Discovery is a cheap fs scan.
  private async pollBrowserSessions(): Promise<void> {
    if (this.handlers.size === 0) return;
    let sessions;
    try {
      sessions = await this.deps.browserDiscovery.listSessions();
    } catch {
      return;
    }
    const names = new Set(sessions.map((s) => s.name));
    const unchanged =
      names.size === this.lastBrowserNames.size && [...names].every((n) => this.lastBrowserNames.has(n));
    if (unchanged) return;
    this.lastBrowserNames = names;
    // Names only — streamPort never leaves the agent (same rule as the `list` reply).
    const payload = sessions.map(({ name }) => ({ name }));
    for (const handler of this.handlers) {
      handler.pushBrowserSessions(payload);
    }
  }

  // Fire-and-forget from the status store, so it must not reject: tmux failing here (its server
  // exiting with its last session) would otherwise be an unhandled rejection, which ends the agent.
  private async broadcastWorkspace(workspaceId: string): Promise<void> {
    let workspaces;
    try {
      workspaces = await listWorkspaces({
        tmux: this.deps.tmux,
        machineId: this.deps.config.machineId,
        sessionPrefix: this.deps.config.sessionPrefix,
        status: this.deps.status,
        repoRemote: this.deps.repoRemote,
        claudeSessions: this.deps.claudeSessions,
        parked: this.deps.parked,
        messagedLast: this.messagedLast,
        stageConfig: this.deps.stageConfig,
        projectIdentity: this.deps.projectIdentity,
      });
    } catch {
      return;
    }
    const workspace = workspaces.find((w) => w.id === workspaceId);
    if (!workspace) {
      return;
    }
    const hidden = await this.deps.hiddenFolders.list();
    if (isHiddenPath(workspace.projectPath, hidden)) {
      return;
    }
    for (const handler of this.handlers) {
      handler.pushWorkspaceUpdated(workspace);
    }
  }

  address(): { port: number } {
    const addr = this.http?.address() as AddressInfo | null;
    return { port: addr?.port ?? 0 };
  }

  stop(): Promise<void> {
    this.channels?.stop();
    this.channels = undefined;
    if (this.titlePoll) {
      clearInterval(this.titlePoll);
      this.titlePoll = null;
    }
    if (this.statsPoll) {
      clearInterval(this.statsPoll);
      this.statsPoll = null;
    }
    this.lastWorkspaces.clear();
    this.lastBrowserNames.clear();
    const http = this.http;
    if (!http) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      http.close((err) => {
        this.http = null;
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
  }
}
