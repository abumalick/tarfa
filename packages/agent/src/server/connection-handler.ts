import { exactTarget } from '../infrastructure/tmux-adapter';
import type { OpenRequest, OpenRequests } from '../application/open-requests';
import { findStage, parseClientMessage, isWorkspaceStatus, type BrowserSession, type ClientMessage, type Workspace, type MachineStats, type GrantRequest } from '@tarfa/contracts';
import type { BoxGrantRequests } from '../application/box-grant-requests';
import type { ClientConnection } from '../ports/client-connection';
import type { PtyPort, PtySession } from '../ports/pty-port';
import type { ViewerRegistry, Viewer } from './viewer-registry';
import type { TmuxPort } from '../ports/tmux-port';
import type { RepoRemotePort } from '../ports/repo-remote-port';
import type { ClaudeSessionsPort } from '../ports/claude-sessions-port';
import type { TranscriptsPort } from '../ports/transcripts-port';
import type { RecentStorePort } from '../ports/recent-store-port';
import type { ProjectListerPort } from '../ports/project-lister-port';
import type { FileReaderPort } from '../ports/file-reader-port';
import type { PathResolver } from '../ports/path-resolver';
import type { DirectoryChecker } from '../ports/directory-checker';
import type { Clock } from '../ports/clock';
import type { IdGenerator } from '../ports/id-generator';
import type { AgentConfig } from '../infrastructure/config';
import type { StatusStorePort } from '../ports/status-store-port';
import type { BrowserDiscoveryPort } from '../ports/browser-discovery-port';
import type { BrowserCommandPort } from '../ports/browser-command-port';
import type { HiddenFoldersPort } from '../ports/hidden-folders-port';
import type { LaunchersPort } from '../ports/launchers-port';
import { normalizeCommand } from '../application/remember-launcher';
import { KNOWN_CLIS } from '../infrastructure/installed-detector';
import type { KeytermsPort } from '../ports/keyterms-port';
import type { DictationKeysPort, DictationKeysWriter } from '../ports/dictation-keys-port';
import { changeDictationKey, type DictationProvider } from '../application/dictation-keys';
import type { WorkspaceLogPort, WorkspaceLogReader } from '../ports/workspace-log-port';
import { listEndedWorkspaces, resumeEndedWorkspace, type EndedWorkspacesDeps } from '../application/ended-workspaces';
import type { ParkedStorePort } from '../ports/parked-store-port';
import type { ProcessScopePort } from '../ports/process-scope-port';
import type { StageConfigPort } from '../ports/stage-config-port';
import type { ProjectIdentityPort } from '../ports/project-identity-port';
import { isHiddenPath } from '../application/is-hidden-path';
import { listWorkspaces } from '../application/list-workspaces';
import { createWorkspace } from '../application/create-workspace';
import { BoxRefusedError } from '../application/spawn-workspace';
import { finishClose, retireWorkspace } from '../application/retire-workspace';
import { parkWorkspace } from '../application/park-workspace';
import type { BoxBackend } from '../ports/box-backend-port';
import { unparkWorkspace } from '../application/unpark-workspace';
import { getRecentPaths } from '../application/get-recent-paths';
import { browseDir } from '../application/browse-dir';
import { makeDir } from '../application/make-dir';
import { readFile } from '../application/read-file';
import { storePastedFile } from '../application/store-pasted-file';
import type { CallPane, CallSession, VoiceCall } from '../application/voice-call';
import { CANCEL_KEY, claudeVoiceListening, type ClaudeVoice, type VoiceSession } from '../application/claude-voice';
import type { LastReplies } from '../application/last-replies';
import { runsClaude } from '@tarfa/contracts';
import type { FileWriterPort } from '../ports/file-writer-port';
import type { ClientLogPort } from '../ports/client-log-port';
import type { ConnectUpstream } from '../ports/browser-stream-port';
import { readServableFile } from '../application/read-servable-file';
import { MediaSender } from '../application/media-sender';
import { boxOutputFilter } from '../application/box-output-filter';
import { BrowserStreamHandler } from './browser-stream-handler';
import { SessionBrowserStreams } from './session-browser-streams';

// Cap on one flushed connection-log batch: the buffer is a few hundred tiny events, so
// anything larger is malformed or hostile.
const CLIENT_LOG_MAX_BYTES = 512 * 1024;

export interface ConnectionHandlerDeps {
  config: AgentConfig;
  tmux: TmuxPort;
  recent: RecentStorePort;
  lister: ProjectListerPort;
  reader: FileReaderPort;
  resolvePath: PathResolver;
  isDirectory: DirectoryChecker;
  clock: Clock;
  ids: IdGenerator;
  pty: PtyPort;
  registry: ViewerRegistry;
  status: StatusStorePort;
  writer: FileWriterPort;
  browserDiscovery: BrowserDiscoveryPort;
  browserCommands: BrowserCommandPort;
  hiddenFolders: HiddenFoldersPort;
  launchers: LaunchersPort;
  // Which of KNOWN_CLIS this machine can run, resolved the way a workspace's command is.
  detectInstalled: (names: string[]) => Promise<string[]>;
  keyterms: KeytermsPort;
  dictationKeys?: DictationKeysPort & DictationKeysWriter;
  workspaceLog: WorkspaceLogPort;
  // Reads the same log back for the recently ended list; without it the list is empty.
  workspaceLogReader?: WorkspaceLogReader;
  parked: ParkedStorePort;
  clientLog: ClientLogPort;
  connectUpstream: ConnectUpstream;
  // Browser viewers, shared by every connection: one viewer per session across them all.
  browserViewers: ViewerRegistry;
  // `closing` is set by an explicit close only: see WsServer.forgetWorkspace.
  forgetWorkspace: (id: string, closing?: boolean) => Workspace | undefined;
  // See WsServer.dropWorkspaceState. Optional so a test without it still closes.
  dropWorkspaceState?: (id: string) => void;
  broadcastClosed: (id: string) => void;
  // WsServer's SendMessage mark, which listWorkspaces turns into `waitingOn`.
  messagedLast?: Pick<ReadonlySet<string>, 'has'>;
  // Without it the phone is offered no stages and a `setStage` is ignored.
  stageConfig?: StageConfigPort;
  projectIdentity?: ProjectIdentityPort;
  // Marks the workspace dismissed in WsServer, so the idle prompt Claude Code sends 60s after a
  // turn ends does not put back the "Needs you" the phone just dismissed.
  dismiss?: (id: string) => void;
  // The phone's "Waiting" pick sets the turn-ended mark, any other pick clears it (WsServer).
  holdTurn?: (id: string, held: boolean) => void;
  /** Boxes' grant requests waiting for a phone (AGENT_FEATURES.boxGrants). */
  grantRequests?: Pick<BoxGrantRequests, 'list' | 'decide' | 'history'>;
  repoRemote?: RepoRemotePort;
  claudeSessions?: ClaudeSessionsPort;
  transcripts?: TranscriptsPort;
  scopes?: ProcessScopePort;
  boxes?: BoxBackend;
  // A boxed create waits this long before checking its session survived launch; a test passes a fake.
  sleep?: (ms: number) => Promise<void>;
  // Shared by every connection (one virtual mic per machine); absent where it can't work.
  claudeVoice?: Pick<ClaudeVoice, 'start' | 'available'>;
  // Absent where this machine cannot carry a call (no TARFA_CALL_DEVICE).
  voiceCall?: Pick<VoiceCall, 'start'>;
  // WsServer's record of each workspace's last reply, read aloud on the phone.
  lastReplies?: Pick<LastReplies, 'get'>;
  // The pages workspaces asked to open (tarfa-open.sh), shown to the device viewing each.
  openRequests?: Pick<OpenRequests, 'get' | 'done'>;
}

// `cancelled` stops a dictation still in its checks, before it has a session to abort.
type PendingVoice = { id: string; workspaceId: string; session: VoiceSession | null; queue: Uint8Array[]; ended: boolean; cancelled: string | null; discarded: boolean };

// `ended` stops a call still in its checks, before it has a session to end: null on purpose, or why.
type PendingCall = { id: string; session: CallSession | null; ended?: string | null };

// Only Claude Code can lead (the skill and the voice call are its own), and a box's sends go to its
// parent alone.
const canLead = (w: { command: string; box?: string }): boolean => !w.box && runsClaude(w.command);

export class ConnectionHandler {
  private authed = false;
  // The dictation this phone is streaming; chunks that arrive before its checks pass wait in `queue`.
  private voice: PendingVoice | null = null;
  // The call this phone carries.
  private call: PendingCall | null = null;
  private attachment:
    | { workspaceId: string; session: PtySession; terminated: boolean; viewer: Viewer }
    | null = null;
  private readonly media: MediaSender;
  private readonly browsers: SessionBrowserStreams;

  constructor(
    private readonly conn: ClientConnection,
    private readonly deps: ConnectionHandlerDeps,
  ) {
    this.media = new MediaSender((m) => conn.send(m));
    this.browsers = new SessionBrowserStreams({
      send: (m) => conn.send(m),
      serve: (client, sessionName) =>
        new BrowserStreamHandler({
          client,
          sessionName,
          discovery: deps.browserDiscovery,
          commands: deps.browserCommands,
          connectUpstream: deps.connectUpstream,
          registry: deps.browserViewers,
        }),
    });
    conn.onMessage((raw) => {
      void this.handle(raw);
    });
    conn.onKeyAuthenticated?.(() => void this.serveAtOnce());
    conn.onClose(() => {
      this.onClose();
    });
  }

  pushWorkspaceUpdated(workspace: Workspace): void {
    if (this.authed) {
      this.conn.send({ type: 'workspaceUpdated', workspace });
    }
  }

  pushClosed(workspaceId: string): void {
    if (this.authed) {
      this.conn.send({ type: 'closed', workspaceId });
    }
  }

  pushOpenUrl(workspaceId: string, request: OpenRequest): void {
    if (this.authed && this.attachment?.workspaceId === workspaceId) {
      this.conn.send({ type: 'openUrl', workspaceId, id: request.id, url: request.url });
    }
  }

  pushDeviceEnrolled(device: { id: string; name: string; at: string; x25519?: string }): void {
    if (this.authed && (device.x25519 === undefined || this.conn.device !== device.x25519)) {
      this.conn.send({ type: 'deviceEnrolled', id: device.id, name: device.name, at: device.at });
    }
  }

  pushGrantRequests(requests: GrantRequest[]): void {
    if (this.authed) this.conn.send({ type: 'grantRequests', requests });
  }

  pushStats(stats: MachineStats): void {
    if (this.authed) {
      this.conn.send({ type: 'stats', stats });
    }
  }

  // A question or menu opened in a workspace being dictated into: from now on its held spaces
  // would land on the menu, so the dictation ends (the phone stops recording on the reply).
  stopVoiceIn(workspaceId: string, reason: string): void {
    if (this.voice?.workspaceId === workspaceId) this.cancelVoice(reason);
  }

  pushBrowserSessions(sessions: BrowserSession[]): void {
    if (this.authed) {
      this.conn.send({ type: 'browserSessions', sessions });
    }
  }

  protected onClose(): void {
    this.dropAudio('The phone disconnected');
    this.media.stop();
    this.browsers.closeAll();
    const att = this.attachment;
    if (!att) return;
    att.terminated = true;
    att.session.kill();
    this.deps.registry.release(att.workspaceId, att.viewer);
    this.attachment = null;
  }

  private async handle(raw: unknown): Promise<void> {
    let message: ClientMessage;
    try {
      message = parseClientMessage(raw);
    } catch (err) {
      this.conn.send({ type: 'error', code: 'bad_message', message: errMsg(err) });
      return;
    }

    if (message.type === 'auth') {
      // A phone served at once still sends its auth; it was answered already.
      if (this.authed) return;
      // Only the transport authenticates: an enrolled device key, or a pairing code it just spent.
      const byKey = this.conn.keyCredential;
      if (byKey) {
        this.authed = true;
        this.conn.send({ type: 'authResult', ok: true, credential: byKey });
      } else {
        this.conn.send({ type: 'authResult', ok: false });
        this.conn.close();
      }
      return;
    }

    if (!this.authed) {
      this.conn.send({ type: 'error', code: 'unauthorized', message: 'authenticate first' });
      return;
    }

    try {
      await this.route(message as Exclude<ClientMessage, { type: 'auth' }>);
    } catch (err) {
      this.conn.send({ type: 'error', code: 'internal', message: errMsg(err) });
    }
  }

  // The transport proved an enrolled device key and the phone asked to be served at once: answer
  // `authResult` and what the phone asks for on every connect, without waiting for its `auth`.
  private async serveAtOnce(): Promise<void> {
    this.authed = true;
    this.conn.send({ type: 'authResult', ok: true, credential: 'device', pushed: true });
    for (const type of ['list', 'listKeyterms'] as const) {
      try {
        await this.route({ type });
      } catch (err) {
        this.conn.send({ type: 'error', code: 'internal', message: errMsg(err) });
      }
    }
  }

  protected async route(message: Exclude<ClientMessage, { type: 'auth' }>): Promise<void> {
    const { config, tmux, recent, lister, reader, resolvePath, isDirectory, clock, ids, status, hiddenFolders, repoRemote, claudeSessions } = this.deps;
    switch (message.type) {
      case 'list': {
        const hidden = await hiddenFolders.list();
        const workspaces = (
          await listWorkspaces({
            tmux,
            machineId: config.machineId,
            sessionPrefix: config.sessionPrefix,
            status,
            repoRemote,
            claudeSessions,
            parked: this.deps.parked,
            messagedLast: this.deps.messagedLast,
            stageConfig: this.deps.stageConfig,
            projectIdentity: this.deps.projectIdentity,
          })
        ).filter((w) => !isHiddenPath(w.projectPath, hidden));
        const claudeVoice = (await this.deps.claudeVoice?.available()) ?? false;
        this.conn.send({ type: 'workspaces', workspaces, claudeVoice });
        if (this.deps.grantRequests) this.conn.send({ type: 'grantRequests', requests: this.deps.grantRequests.list() });
        await this.sendBrowserSessions();
        return;
      }
      case 'getRecentPaths': {
        const hidden = await hiddenFolders.list();
        this.conn.send({ type: 'recentPaths', paths: await getRecentPaths({ recent, hidden }) });
        return;
      }
      case 'browseDir': {
        const hidden = await hiddenFolders.list();
        const { subdirs, files } = await browseDir({ lister, hidden }, message.path, await this.allowedRoots());
        this.conn.send({ type: 'dirEntries', path: message.path, subdirs, files });
        return;
      }
      case 'makeDir': {
        const allowed = await this.allowedRoots();
        const hidden = await hiddenFolders.list();
        const created = await makeDir({ lister }, message.parent, message.name, allowed);
        const { subdirs, files } = await browseDir({ lister, hidden }, created, allowed);
        this.conn.send({ type: 'dirEntries', path: created, subdirs, files });
        return;
      }
      case 'listRoots': {
        this.conn.send({ type: 'roots', roots: config.projectRoots });
        return;
      }
      // Sent by PWAs from before the keyboard bar lost its command shortcuts; answering it
      // with an error would show them a banner on every connect.
      case 'listCommands':
        return;
      case 'listLaunchers':
        await this.sendLaunchers();
        return;
      case 'forgetLauncher':
        await this.deps.launchers.forget(message.command);
        await this.sendLaunchers();
        return;
      case 'listKeyterms': {
        this.conn.send({ type: 'keyterms', keyterms: await this.deps.keyterms.list() });
        return;
      }
      case 'getDictationKeys':
        this.conn.send({ type: 'dictationKeys', ...(await this.deps.dictationKeys?.read()) });
        return;
      case 'setDictationKey':
        this.conn.send({ type: 'dictationKeySet', id: message.id, provider: message.provider, ...(await this.setDictationKey(message.provider, message.key)) });
        return;
      case 'readFile': {
        const { binary, data, truncated } = await readFile({ reader }, message.path, await this.allowedRoots());
        this.conn.send({ type: 'fileContents', path: message.path, data, truncated, binary });
        return;
      }
      case 'create': {
        let workspace: Workspace;
        try {
          workspace = await createWorkspace(
            {
              tmux, recent, resolvePath, isDirectory, clock, ids, machineId: config.machineId,
              ...(this.deps.boxes ? { boxes: this.deps.boxes } : {}),
              ...(this.deps.sleep ? { sleep: this.deps.sleep } : {}),
            },
            { projectPath: message.projectPath, command: message.command, ...(message.box ? { box: true } : {}) },
          );
        } catch (err) {
          if (!(err instanceof BoxRefusedError)) throw err;
          this.conn.send({ type: 'error', code: err.code, message: err.message });
          return;
        }
        if (message.lead && canLead(workspace)) status.setLead(workspace.id, true);
        this.conn.send({ type: 'workspaceUpdated', workspace: { ...workspace, ...(status.getLead(workspace.id) ? { lead: true as const } : {}) } });
        const remembered = message.remember ? normalizeCommand(message.command) : null;
        if (remembered) await this.deps.launchers.remember(remembered).catch(() => undefined);
        return;
      }
      case 'close': {
        const retired = await retireWorkspace(
          { ...this.deps, tmux, snapshot: (id) => this.snapshotWorkspace(id) },
          message.workspaceId,
        );
        // The tmux session is gone, so the workspace is closed as far as any device is
        // concerned — say so now. What remains (tearing down agent-browser sessions, which
        // waits on a Chrome shutdown, and stopping the pane's scope, which waits on
        // systemd, and collecting a boxed workspace's box, which waits on a git fetch) only
        // touches this machine, and made the phone's close button feel like it had hung.
        this.conn.send({ type: 'closed', workspaceId: message.workspaceId });
        this.deps.broadcastClosed(message.workspaceId);
        void finishClose(this.deps, message.workspaceId, retired);
        return;
      }
      case 'setStatus': {
        if (!isWorkspaceStatus(message.status)) {
          return;
        }
        // `parked` is the park gesture: it frees the workspace's resources rather than
        // just relabelling it. parkWorkspace sets the status itself (last, so the
        // onChange broadcast sees the record already written), and is a no-op when a
        // record already exists.
        if (message.status === 'parked') {
          const workspace =
            this.deps.forgetWorkspace(message.workspaceId) ??
            (await this.snapshotWorkspace(message.workspaceId));
          if (workspace) {
            const result = await parkWorkspace(
              {
                parked: this.deps.parked,
                tmux: this.deps.tmux,
                status: this.deps.status,
                clock: this.deps.clock,
              },
              workspace,
            );
            if (result === 'boxed') {
              this.conn.send({
                type: 'error',
                code: 'park-boxed',
                message: 'A boxed workspace keeps running in its box; close it instead.',
              });
            }
            if (result === 'not-restorable') {
              this.conn.send({
                type: 'error',
                code: 'not-restorable',
                message:
                  "Can't park yet: Tarfa hasn't seen a Claude session id for this workspace. Send it a message first, then park.",
              });
            }
          }
          return;
        }
        // A "Waiting" pick: dismissing a needs-feedback row must outlast the turn's idle prompt.
        const waits = message.status === 'working' && message.waiting === true;
        if (waits && status.get(message.workspaceId) === 'needs-feedback') {
          this.deps.dismiss?.(message.workspaceId);
        }
        this.deps.holdTurn?.(message.workspaceId, waits);
        // The store's onChange (wired in WsServer) broadcasts the refreshed workspace to
        // every connection, so the sender and other devices both observe the new status.
        status.set(message.workspaceId, message.status);
        return;
      }
      case 'setUrgent': {
        // Same broadcast path as setStatus: onChange fans the refreshed workspace out to
        // every device. Orthogonal to status — the pin persists across status changes.
        status.setUrgent(message.workspaceId, message.urgent);
        return;
      }
      case 'setLead': {
        await this.setLead(message.workspaceId, message.lead);
        return;
      }
      case 'attach': {
        // A parked workspace has no tmux session — recreate it (resuming the Claude
        // conversation) before attaching. Keyed on the parked record, never on the
        // status string: the postponed->parked rename leaves pre-existing LIVE
        // workspaces labelled `parked` with no record, and those must attach normally.
        const result = await unparkWorkspace(
          {
            parked: this.deps.parked,
            tmux: this.deps.tmux,
            isDirectory: this.deps.isDirectory,
            status: this.deps.status,
            ...(this.deps.boxes ? { boxes: this.deps.boxes } : {}),
          },
          message.workspaceId,
        );
        if (result === 'missing-directory') {
          this.conn.send({
            type: 'error',
            code: 'missing-directory',
            message: 'the project directory no longer exists',
          });
          return;
        }
        if (result === 'boxes-unavailable') {
          this.conn.send({ type: 'error', code: 'boxes-unavailable', message: "the workspace's box cannot be reached: is the box VM up?" });
          return;
        }
        if (result === 'boxes-need-title-lock') {
          this.conn.send({ type: 'error', code: 'boxes-need-title-lock', message: 'boxed workspaces need tmux 3.5 or later, which can stop the box from renaming its workspace' });
          return;
        }
        if (result === 'box-missing') {
          this.conn.send({ type: 'error', code: 'box-missing', message: 'this parked workspace names no box to re-attach to' });
          return;
        }
        // Enable OSC 8 hyperlink passthrough before the attach client connects — tmux
        // reads terminal-features at attach time and otherwise strips Claude Code's links.
        await tmux.ensureHyperlinks?.();
        // Read from tmux's own @tarfa_box, never from the phone: a box's output is untrusted.
        const boxed = (await tmux.listSessions(this.deps.config.sessionPrefix)).some((s) => s.name === message.workspaceId && s.box);
        this.attach(message.workspaceId, message.cols, message.rows, boxed);
        return;
      }
      case 'detach': {
        if (this.attachment?.workspaceId === message.workspaceId) {
          this.teardownAttachment('closed');
        }
        return;
      }
      case 'input': {
        if (this.attachment?.workspaceId === message.workspaceId) {
          this.attachment.session.write(Buffer.from(message.data, 'base64').toString('utf8'));
        }
        return;
      }
      case 'resize': {
        if (this.attachment?.workspaceId === message.workspaceId) {
          this.attachment.session.resize(message.cols, message.rows);
        }
        return;
      }
      case 'putFile': {
        const projectPath = await this.workspacePath(message.workspaceId);
        if (!projectPath) {
          this.conn.send({ type: 'error', code: 'unknown_workspace', message: `unknown workspace: ${message.workspaceId}` });
          return;
        }
        const bytes = new Uint8Array(Buffer.from(message.data, 'base64'));
        const path = await storePastedFile({ writer: this.deps.writer }, { projectPath, name: message.name, bytes });
        this.conn.send({ type: 'fileStored', workspaceId: message.workspaceId, path });
        return;
      }
      case 'voiceStart': {
        const { workspaceId, id } = message;
        this.cancelVoice('Superseded by a newer dictation');
        const voice: PendingVoice = { id, workspaceId, session: null, queue: [], ended: false, cancelled: null, discarded: false };
        this.voice = voice;
        const reply = (error: string | null) => {
          if (this.voice === voice) this.voice = null;
          this.conn.send(error ? { type: 'voiceDone', id, ok: false, error } : { type: 'voiceDone', id, ok: true });
        };
        if (!this.deps.claudeVoice) return reply('Claude voice needs a Linux machine with the voice loopback set up');
        if (this.attachment?.workspaceId !== workspaceId) return reply('Open the workspace before dictating');
        // Anywhere but Claude's prompt the held spaces would be typed.
        const tmuxSession = (await this.deps.tmux.listSessions(this.deps.config.sessionPrefix)).find((s) => s.name === workspaceId);
        if (!tmuxSession || !runsClaude(tmuxSession.command)) return reply('Claude voice works only in a Claude Code workspace');
        // A question or permission menu takes space as a key (into its text field, or toggling a
        // choice), not as /voice. Only a tmux patched for OSC 7501 can tell; elsewhere this passes.
        if (tmuxSession.program?.state === 'blocked') return reply('Answer Claude’s question first, then dictate');
        if (voice.discarded) return reply(null);
        if (voice.cancelled) return reply(voice.cancelled);
        const typeInto = (data: string) => {
          if (this.attachment?.workspaceId === workspaceId) this.attachment.session.write(data);
        };
        const tmux = this.deps.tmux;
        const session = this.deps.claudeVoice.start(() => typeInto(' '), {
          listening: async () => !!tmux.capturePane && claudeVoiceListening(await tmux.capturePane(workspaceId, 0)),
          pressCancel: () => typeInto(CANCEL_KEY),
        });
        voice.session = session;
        for (const pcm of voice.queue.splice(0)) session.write(pcm);
        if (voice.ended) session.end();
        void session.done.then(reply);
        return;
      }
      case 'voiceChunk': {
        const voice = this.voice;
        if (voice?.id !== message.id || voice.ended) return;
        const pcm = new Uint8Array(Buffer.from(message.data, 'base64'));
        if (voice.session) voice.session.write(pcm);
        else voice.queue.push(pcm);
        return;
      }
      case 'voiceCancel': {
        const voice = this.voice;
        if (voice?.id !== message.id || voice.ended) return;
        // Kept as the current dictation until it settles, so a newer one, a question opening or
        // the phone leaving still stops it while it waits for Claude to show it listens.
        voice.ended = true;
        voice.discarded = true;
        voice.session?.cancel();
        return;
      }
      case 'voiceEnd': {
        const voice = this.voice;
        if (voice?.id !== message.id || voice.discarded) return;
        voice.ended = true;
        voice.session?.end();
        return;
      }
      case 'callStart':
        await this.startCall(message.workspaceId, message.id);
        return;
      case 'callAudio':
        if (this.call?.id === message.id) this.call.session?.write(new Uint8Array(Buffer.from(message.data, 'base64')));
        return;
      case 'callAck':
        if (this.call?.id === message.id) this.call.session?.ack();
        return;
      case 'callEnd':
        if (this.call?.id === message.id) this.endCall(null);
        return;
      case 'openUrlDone': {
        this.deps.openRequests?.done(message.workspaceId, message.id);
        return;
      }
      case 'lastReply': {
        this.conn.send({ type: 'lastReply', workspaceId: message.workspaceId, text: await this.lastReply(message.workspaceId) });
        return;
      }
      case 'ping': {
        this.conn.send({ type: 'pong' });
        return;
      }
      case 'startBrowser': {
        try {
          await this.deps.browserCommands.start(message.workspaceId);
        } catch (err) {
          this.conn.send({ type: 'error', code: 'start-browser-failed', message: errMsg(err) });
          return;
        }
        await this.sendBrowserSessions();
        return;
      }
      case 'readMedia': {
        const { id, path } = message;
        await this.media.request(id, async () =>
          readServableFile({ reader: this.deps.reader }, path, await this.allowedRoots()),
        );
        return;
      }
      case 'mediaAck':
        this.media.ack(message.id, message.seq);
        return;
      case 'mediaCancel':
        this.media.cancel(message.id);
        return;
      case 'browserOpen':
        this.browsers.open(message.stream, message.session);
        return;
      case 'browser':
        this.browsers.deliver(message.stream, message.data);
        return;
      case 'browserAck':
        this.browsers.ack(message.stream);
        return;
      case 'browserClose':
        this.browsers.close(message.stream);
        return;
      case 'setStage':
        await this.setStage(message.workspaceId, message.stage);
        return;
      case 'decideGrant': {
        if (!this.deps.grantRequests) {
          this.conn.send({ type: 'grantDecided', id: message.id, approved: message.approve, ok: false, error: 'grants are off on this agent' });
          return;
        }
        const decided = await this.deps.grantRequests.decide(message.id, message.approve);
        this.conn.send({ type: 'grantDecided', id: message.id, approved: message.approve, ...(decided.ok ? { ok: true } : { ok: false, error: decided.error }) });
        return;
      }
      case 'grantHistory':
        this.conn.send({ type: 'grantHistory', workspaceId: message.workspaceId, entries: this.deps.grantRequests?.history(message.workspaceId) ?? [] });
        return;
      case 'listEnded':
        this.conn.send({ type: 'ended', workspaces: await this.endedWorkspaces() });
        return;
      case 'resumeEnded': {
        const deps = this.endedDeps();
        const result = deps ? await resumeEndedWorkspace(deps, message.workspaceId) : 'not-found';
        if (result === 'not-found') {
          this.conn.send({ type: 'error', code: 'not-found', message: 'this workspace is no longer in the recently ended list' });
        } else if (result === 'not-resumable') {
          this.conn.send({ type: 'error', code: 'not-resumable', message: "this workspace's conversation cannot be resumed" });
        }
        this.conn.send({ type: 'ended', workspaces: await this.endedWorkspaces() });
        return;
      }
      case 'clientLog': {
        // Answered either way: the PWA keeps its events buffered until it sees `ok`.
        let ok = JSON.stringify(message.batch).length <= CLIENT_LOG_MAX_BYTES;
        if (ok) ok = await this.deps.clientLog.append(message.batch).then(() => true, () => false);
        this.conn.send({ type: 'clientLogAck', id: message.id, ok });
        return;
      }
      default: {
        const exhaustive: never = message;
        void exhaustive;
        this.conn.send({ type: 'error', code: 'unsupported', message: 'unhandled message' });
      }
    }
  }

  // The last Stop hook's reply, else the transcript's: an agent restart forgets the former.
  private endedDeps(): EndedWorkspacesDeps | undefined {
    const { workspaceLogReader, transcripts, parked, tmux, status, hiddenFolders, clock, config } = this.deps;
    if (!workspaceLogReader || !transcripts) return undefined;
    return { log: workspaceLogReader, transcripts, parked, tmux, status, hiddenFolders, clock, sessionPrefix: config.sessionPrefix };
  }

  private async endedWorkspaces() {
    const deps = this.endedDeps();
    return deps ? listEndedWorkspaces(deps).catch(() => []) : [];
  }

  private async lastReply(workspaceId: string): Promise<string | null> {
    const remembered = this.deps.lastReplies?.get(workspaceId);
    if (remembered) return remembered;
    const sessionId = this.deps.status.getClaudeSessionId(workspaceId);
    if (!sessionId || !this.deps.transcripts) return null;
    return this.deps.transcripts.lastReply(sessionId).catch(() => null);
  }

  // Names only — the stream port stays agent-side (the PWA reaches a stream through a
  // `browserOpen` side channel in its session, never the upstream port directly). Discovery failure degrades to an
  // empty list so a broken agent-browser install can never break the `list` reply.
  private async sendBrowserSessions(): Promise<void> {
    let sessions: Array<{ name: string }> = [];
    try {
      sessions = (await this.deps.browserDiscovery.listSessions()).map(({ name }) => ({ name }));
    } catch {
      // degrade to []
    }
    this.conn.send({ type: 'browserSessions', sessions });
  }

  // The set of paths a client may browse/read: the configured roots ∪ the live workspaces'
  // project paths, so a workspace's own tree is reachable even outside TARFA_PROJECT_ROOTS.
  private async sendLaunchers(): Promise<void> {
    const [detected, custom] = await Promise.all([this.deps.detectInstalled(KNOWN_CLIS), this.deps.launchers.list()]);
    this.conn.send({ type: 'launchers', detected, custom });
  }

  // The stage says where the task is, not what runs now, so a pick leaves the status alone.
  private async setStage(workspaceId: string, name: string): Promise<void> {
    const { stageConfig, status, parked } = this.deps;
    if (!stageConfig) return;
    // An id that is neither live nor parked would leave an entry a reused id inherits.
    const projectPath = (await this.workspacePath(workspaceId)) ?? (await parked.get(workspaceId))?.projectPath;
    if (projectPath === undefined) return;
    const stage = findStage(await stageConfig.stagesFor(projectPath), name);
    if (!stage) return;
    status.setStage(workspaceId, { name: stage.name, kind: stage.kind });
  }

  private async setLead(workspaceId: string, lead: boolean): Promise<void> {
    const { tmux, config, parked, status } = this.deps;
    if (lead) {
      const live = (await tmux.listSessions(config.sessionPrefix)).find((s) => s.name === workspaceId);
      const target = live ?? (await parked.get(workspaceId));
      if (!target || !canLead(target)) return;
    }
    status.setLead(workspaceId, lead);
  }

  private async allowedRoots(): Promise<string[]> {
    const { config, tmux, status } = this.deps;
    const workspaces = await listWorkspaces({
      tmux,
      machineId: config.machineId,
      sessionPrefix: config.sessionPrefix,
      status,
      messagedLast: this.deps.messagedLast,
    });
    return [...config.projectRoots, ...workspaces.map((w) => w.projectPath)];
  }

  // The live workspace matching this id, freshly queried from tmux — used as a fallback
  // when no poll has observed this workspace yet (e.g. it was created and closed within
  // the same title-poll tick).
  private async snapshotWorkspace(workspaceId: string): Promise<Workspace | undefined> {
    const { config, tmux, status } = this.deps;
    const workspaces = await listWorkspaces({
      tmux,
      machineId: config.machineId,
      sessionPrefix: config.sessionPrefix,
      status,
      messagedLast: this.deps.messagedLast,
    });
    return workspaces.find((w) => w.id === workspaceId);
  }

  // The cwd a workspace runs in (its projectPath), or undefined if no live session has that
  // id. Used to anchor a pasted file under the workspace's own `.tmp/files/`.
  private async workspacePath(workspaceId: string): Promise<string | undefined> {
    return (await this.snapshotWorkspace(workspaceId))?.projectPath;
  }

  private attach(workspaceId: string, cols: number, rows: number, boxed: boolean): void {
    if (this.attachment) {
      // The phone came back to the terminal (from a file, or a refresh): its call goes on.
      this.teardownAttachment('closed', this.attachment.workspaceId === workspaceId);
    }
    const session = this.deps.pty.spawn({
      command: 'tmux',
      args: ['attach-session', '-t', exactTarget(workspaceId)],
      cols,
      rows,
    });
    const viewer: Viewer = {
      detach: () => {
        if (this.attachment?.session !== session) return;
        this.dropAudio('The workspace was opened on another device');
        this.attachment.terminated = true;
        session.kill();
        this.attachment = null;
        this.conn.send({ type: 'detached', workspaceId, reason: 'opened-elsewhere' });
      },
    };
    const att = { workspaceId, session, terminated: false, viewer };
    this.attachment = att;
    this.deps.registry.acquire(workspaceId, viewer);

    const filter = boxed ? boxOutputFilter() : (data: string) => data;
    session.onData((data) => {
      const text = filter(data);
      if (!text) return;
      this.conn.send({
        type: 'output',
        workspaceId,
        data: Buffer.from(text, 'utf8').toString('base64'),
      });
    });
    session.onExit(() => {
      if (att.terminated) return;
      if (this.attachment === att) {
        this.dropAudio('The workspace closed');
        this.attachment = null;
      }
      this.deps.registry.release(workspaceId, viewer);
      this.conn.send({ type: 'detached', workspaceId, reason: 'closed' });
    });

    this.conn.send({ type: 'attached', workspaceId });
    const pending = this.deps.openRequests?.get(workspaceId);
    if (pending) this.pushOpenUrl(workspaceId, pending);
  }

  // Any enrolled phone of this machine may change its key: it can already run anything in a
  // terminal here. A thrown error may name the file, never the key, but is worded here anyway.
  private async setDictationKey(provider: DictationProvider, key: string | null): Promise<{ ok: true } | { ok: false; error: string }> {
    const store = this.deps.dictationKeys;
    if (!store) return { ok: false, error: 'this agent keeps no dictation keys' };
    try {
      return await changeDictationKey(store, provider, key);
    } catch {
      return { ok: false, error: 'the keys file could not be written' };
    }
  }

  private dropAudio(reason: string): void {
    this.cancelVoice(reason);
    this.endCall(reason);
  }

  private endCall(reason: string | null): void {
    const call = this.call;
    if (!call) return;
    this.call = null;
    call.ended = reason;
    call.session?.end(reason);
  }

  private async startCall(workspaceId: string, id: string): Promise<void> {
    this.endCall('Superseded by a newer call');
    const call: PendingCall = { id, session: null };
    this.call = call;
    const reply = (error: string | null) => {
      if (this.call === call) this.call = null;
      this.conn.send(error ? { type: 'callEnded', id, error } : { type: 'callEnded', id });
    };
    const { voiceCall, tmux } = this.deps;
    const { capturePane, sendText, sendKeys } = tmux;
    if (!voiceCall || !capturePane || !sendText || !sendKeys) return reply('This machine is not set up for voice calls');
    if (this.attachment?.workspaceId !== workspaceId) return reply('Open the workspace before calling');
    const sessions = await tmux.listSessions(this.deps.config.sessionPrefix).catch(() => []);
    const tmuxSession = sessions.find((s) => s.name === workspaceId);
    // A box has no sound devices.
    if (!tmuxSession || !runsClaude(tmuxSession.command) || tmuxSession.box) return reply('Calls work only in a Claude Code workspace outside a box');
    if (tmuxSession.program?.state === 'blocked') return reply('Answer Claude’s question first, then call');
    if (call.ended !== undefined) return reply(call.ended);
    const paneOf = (name: string): CallPane => ({
      screen: () => capturePane.call(tmux, name, 0),
      text: (text) => sendText.call(tmux, name, text),
      keys: (keys) => sendKeys.call(tmux, name, keys),
    });
    const others = async () => sessions.filter((s) => s.name !== workspaceId && !s.box && runsClaude(s.command)).map((s) => paneOf(s.name));
    const session = voiceCall.start(paneOf(workspaceId), others, {
      onStarted: () => this.conn.send({ type: 'callStarted', id }),
      onAudio: (pcm) => this.conn.send({ type: 'callAudio', id, data: Buffer.from(pcm).toString('base64') }),
    });
    if (!session) return reply('The machine’s microphone is in use: a dictation or a call is still running');
    call.session = session;
    void session.done.then(reply);
  }

  // A dictation lives only as long as its attachment: without one the held spaces go nowhere,
  // and the machine's one dictation slot would stay taken.
  private cancelVoice(reason: string): void {
    const voice = this.voice;
    if (!voice) return;
    this.voice = null;
    voice.cancelled = reason;
    voice.session?.abort(reason);
  }

  private teardownAttachment(reason: 'closed', keepCall = false): void {
    const att = this.attachment;
    if (!att) return;
    if (keepCall) this.cancelVoice('The workspace was closed');
    else this.dropAudio('The workspace was closed');
    att.terminated = true;
    att.session.kill();
    this.deps.registry.release(att.workspaceId, att.viewer);
    this.attachment = null;
    this.conn.send({ type: 'detached', workspaceId: att.workspaceId, reason });
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
