import type { AgentMessage, BrowserSession, ClientMessage, EndedWorkspace, MachineStats, MediaResult, Workspace, WorkspaceStatus } from '@tarfa/contracts';
import { AGENT_FEATURES, imageMediaType, pdfMediaType, audioMediaType, parseWorkspaceLink, runsClaude, type WorkspaceLink, type GrantRequest, type GrantHistoryEntry } from '@tarfa/contracts';
import { linkedMachine, resolveLinkOpen } from './core/workspace-link-open';
import { normalizeProjectPath } from './core/resolve-path';
import { SvelteSet } from 'svelte/reactivity';
import { agentTooOld, MIN_AGENT_VERSION } from './core/agent-skew';
import type { ConnectionManager } from './core/connection-manager';
import type { WorkspaceAggregator } from './core/workspace-aggregator';
import type { SettingsStore, MachineConfig } from './core/settings-store';
import { clampFontSize, isConnectable, TERMINAL_FONT_DEFAULT } from './core/settings-store';
import type { ConnectionDiagnostic, ConnectionStatus } from './core/machine-connection';
import type { ConnectionLog } from './core/connection-log';
import { deriveHomeView, type HomeView } from './core/home-view';
import { imageFiles, neighbor, position } from './core/image-nav';
import { audioFiles } from './core/audio-nav';
import { readSharedFile, consumeSharedFile, type CacheLike } from './core/shared-file';
import { checkUploadSize } from './core/upload-limit';
import { joinBrowserSessions } from './core/browser-sessions';
import { filterWorkspaces, folderProject, projectFolderLabel, projectLabel, type FilterMode } from './core/project-folders';
import { projectColor } from './core/project-colors';
import { deriveProjectChips, chipLabels, type ProjectChip } from './core/project-chips';
import { needsYou } from './core/stage-groups';
import { nextWorkspace } from './core/next-workspace';
import { BrowserStream, type BrowserStreamDeps } from './core/browser-stream';
import { SessionChannels } from './core/session-channels';
import { flushConnectionLog } from './core/connection-log-flush';
import { UnreadableDeviceKeyError, type KeyStorage } from './core/ports/device-identity';
import { describeError } from './core/describe-error';
import { parsePairingLink } from '@tarfa/secure-channel';
import { acceptPairingLink, pairingPlan, readPairingLink } from './core/pairing';

/** A boxed workspace's grant request, as its card shows it: everything but `reason` is the host's. */
export interface GrantAsk {
  machineId: string;
  machine: string;
  workspace: string;
  request: GrantRequest;
  deciding: boolean;
}

export interface DeviceNotice {
  machine: string;
  id: string;
  name: string;
  at: string;
}

export interface DeviceKeyInfo {
  fingerprint: string;
  storage: { x25519: KeyStorage; ed25519: KeyStorage };
  fallback?: { x25519?: string; ed25519?: string };
}
import { SpeechToText, type DictationState } from './core/speech-to-text';
import { mergeKeyterms } from './core/keyterms';
import { DEFAULT_PRESETS, currentPreset, type DictationPreset, type DictationProvider, type PresetKeys } from './core/dictation-presets';
import { dictationKey, dictationKeySources, type AgentDictationKeys } from './core/dictation-key-source';
import type { KeyRoute } from './core/dictation-setup';
import type { AudioRecorder } from './core/ports/audio-recorder';
import type { Transcriber } from './core/ports/transcriber';
import type { VoiceLink } from './core/claude-voice';
import { PhoneCall, type CallFailure, type CallView } from './core/phone-call';
import type { PcmPlayer } from './core/ports/pcm-player';
import type { CallMic } from './core/ports/pcm-source';
import type { HeldLock } from './core/wake-lock-recorder';
import { resolveLanguage, type LanguageChoice } from './core/i18n/language';
import { bytesToBase64 } from './core/base64';
import { language, msg, setLanguage } from './i18n.svelte';
import { ReadAloud, type ReadAloudState } from './core/read-aloud';
import { replyLanguage } from './core/reply-language';
import { AddressSync } from './core/address-sync';
import type { SpeechPort } from './core/ports/speech';
import type { AudioOutput } from './core/ports/audio-output';
import type { ListedVoice, TextToSpeech, VoiceCatalog } from './core/ports/text-to-speech';
import { AudioReadAloud, type AudioReadAloudFailure } from './core/audio-read-aloud';
import {
  DEFAULT_ELEVENLABS_VOICE,
  DEFAULT_READ_ALOUD_VOICE,
  effectiveSource,
  elevenLabsVoice,
  type ElevenLabsVoice,
  type ReadAloudSource,
  type ReadAloudVoiceChoice,
} from './core/read-aloud-voice';

function phoneLanguages(): readonly string[] {
  return globalThis.navigator?.languages ?? [];
}

type View = 'list' | 'terminal' | 'settings' | 'create' | 'browser' | 'viewer' | 'browserView';

// Terminal output: base64 of the pty's UTF-8 bytes. Decode base64 → bytes → UTF-8 string.
// (Writing the raw `atob` latin1 string instead mangles every non-ASCII byte — box-drawing,
// accents — into mojibake and breaks the render.)
function decode(b64: string): string {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}
// Terminal input: encode the string as UTF-8 bytes, then base64 (utf8-safe — plain
// btoa throws on non-latin1 input).
function encode(text: string): string {
  return bytesToBase64(new TextEncoder().encode(text));
}

// How long to show the "Connecting…" home screen before concluding the machines are
// unreachable (phone offline, agent down or its address unreachable) and switching to the reconnect screen.
const GRACE_MS = 4000;
// A machine that has connected before is known-reachable, so we give it a much longer calm
// "Reconnecting…" window before falling through to the actionable "Can't reach" screen — a
// brief blip (phone waking, backoff) shouldn't alarm, but a genuine extended outage (phone
// offline, agent down) still surfaces the network hint + Reconnect button so the user can act.
const RECONNECT_GRACE_MS = 25_000;
// How long after the end of a Claude voice dictation the agent may take to answer before it
// is taken not to support it: the last second of playback, the release and Claude's transcription.
export const VOICE_REPLY_MS = 20_000;
// How long a machine page waits for the agent to answer a key it sent.
export const KEY_SAVE_REPLY_MS = 10_000;
const DICTATION_KEY_PROVIDERS: DictationProvider[] = ['elevenlabs', 'openrouter'];

// `removing` says which word an ok reply earns; `error` is the agent's wording or ours.
export type DictationKeySave = { state: 'pending'; id: string; removing: boolean } | { state: 'saved' | 'removed' } | { state: 'failed'; error: string };
// How long the phone waits for the agent's `lastReply` before saying it got no answer.
export const READ_ALOUD_REPLY_MS = 8_000;

export class TarfaStore {
  view = $state<View>('list');
  workspaces = $state<Workspace[]>([]);
  // Connection ids whose workspace list has arrived since they last came online.
  listedMachines = $state<string[]>([]);
  statuses = $state<Record<string, ConnectionStatus>>({});
  // A pairing link opened outside the Home Screen app on iOS, held unspent for the owner to carry
  // into the app (`outsideInstalledApp`).
  installFirst = $state<{ name: string; link: string } | null>(null);
  // True once the connect grace period has elapsed with no machine online: it flips the home
  // screen from "Connecting…" to "Can't reach your machines". Reset whenever a machine is
  // online (or on a manual reconnect) so a later drop gets a fresh grace, not an instant
  // unreachable screen.
  graceElapsed = $state(false);
  // The last connection failure per machine, surfaced in Settings so a user can see why
  // a machine won't connect. Cleared once that machine reaches `online`.
  lastConnectionError = $state<Record<string, ConnectionDiagnostic | undefined>>({});
  // This device's identity, shown in Settings; null until loaded or where unavailable.
  deviceKey = $state<DeviceKeyInfo | null>(null);
  // Why this device has no identity, when loading or creating it failed.
  deviceKeyError = $state<string | null>(null);
  // The stored identity reads back malformed: the one case Settings offers to make a new one.
  deviceKeyUnreadable = $state(false);
  machines = $state<MachineConfig[]>([]);
  // Machines whose agent reports a version below the minimum: informational, the connection stays open.
  agentTooOld = $state<Record<string, boolean>>({});
  // Machines that have reached `online` at least once this session — i.e. known-reachable, so
  // they auto-retry forever. Used to show a calm "Reconnecting…" instead of "Can't reach"
  // while such a machine is briefly down. Reactive record (not a Set) so `homeView` recomputes.
  reachedOnce = $state<Record<string, boolean>>({});
  // Enabled machines the agent refused, and why: the home screen shows these in place
  // of the network hint, which would send the owner after the wrong cause.
  refusals = $derived(
    this.machines
      .filter((m) => isConnectable(m) && this.statuses[m.id] !== 'online' && this.lastConnectionError[m.id]?.refused)
      .map((m) => ({ id: m.id, message: this.lastConnectionError[m.id]!.message })),
  );
  // Which home screen to show: add-machine / connecting / reconnecting / unreachable / create / list.
  homeView = $derived.by<HomeView>(() =>
    deriveHomeView({
      enabledMachineCount: this.machines.filter(isConnectable).length,
      anyOnline: this.machines.some(
        (m) => isConnectable(m) && this.statuses[m.id] === 'online',
      ),
      workspaceCount: this.workspaces.length,
      graceElapsed: this.graceElapsed,
      listsPending: this.machines.some(
        (m) => isConnectable(m) && this.statuses[m.id] === 'online' && !this.listedMachines.includes(m.id),
      ),
      // Calm "Reconnecting…" only within the (longer) grace window; once it elapses we fall
      // through to the actionable "Can't reach" screen so an extended outage isn't an eternal
      // spinner. `graceElapsed` here reflects RECONNECT_GRACE_MS (see recomputeGrace).
      // A machine refused for good is not retrying, so it is never "Reconnecting…".
      anyReconnecting:
        !this.graceElapsed &&
        this.machines.some(
          (m) => isConnectable(m) && this.reachedOnce[m.id] && this.statuses[m.id] !== 'online' && !this.lastConnectionError[m.id]?.final,
        ),
      anyRefusedForGood: this.machines.some(
        (m) => isConnectable(m) && this.statuses[m.id] !== 'online' && this.lastConnectionError[m.id]?.final,
      ),
    }),
  );
  // The machine used for the last create, so the New workspace view can preselect it.
  lastMachineId = $state<string | null>(null);
  // The command run for the last create, so the New workspace view can preselect it.
  lastCommand = $state<string | null>(null);
  active = $state<Workspace | null>(null);
  // A page the workspace on screen asked to open (its BROWSER), shown as a card until answered.
  openRequest = $state<{ machineId: string; workspaceId: string; id: string; url: string } | null>(null);
  recentPaths = $state<Record<string, string[]>>({});
  // The agent's configured project roots, per machine, used as the folder picker's
  // top-level browse points. Filled from the `roots` reply to `listRoots` (sent on goCreate).
  machineRoots = $state<Record<string, string[]>>({});
  // What each machine offers in the Create Workspace command list: the known CLIs it has
  // installed and the custom commands launched there. Filled from the `launchers` reply to
  // `listLaunchers` (sent whenever the create form opens); absent for an agent too old to answer.
  machineLaunchers = $state<Record<string, { detected: string[]; custom: string[] }>>({});
  // The agent machine's dictation vocabulary, per machine, sent to ElevenLabs with each
  // transcription. Filled from the `keyterms` reply to `listKeyterms` (sent on every connect).
  machineKeyterms = $state<Record<string, string[]>>({});
  // The agent machine's current load, per machine, shown by the home screen's load strip.
  // Pushed by the agent on a timer and dropped when the machine goes offline: a reading is
  // only true for the moment it was taken.
  machineStats = $state<Record<string, MachineStats>>({});
  // Whether each machine's agent can play a Claude voice dictation, from its `workspaces` reply.
  private claudeVoiceOn = $state<Record<string, boolean>>({});
  // The cgroup's cumulative OOM-kill count when this client first saw it, per machine. The
  // absolute figure is meaningless (it counts the life of the cgroup); only growth since we
  // started watching means a kill the user just took. Deliberately NOT dropped on offline:
  // a kill landing while the phone is backgrounded is the one most worth surfacing.
  private oomBaseline: Record<string, number> = {};
  dirEntries = $state<{ path: string; subdirs: string[]; files: string[] } | null>(null);

  // OOM kills this machine has taken since the client first saw its counter.
  oomKillsSince(machineId: string): number {
    const kills = this.machineStats[machineId]?.limit?.oomKills;
    const baseline = this.oomBaseline[machineId];
    if (kills === undefined || baseline === undefined) return 0;
    return Math.max(0, kills - baseline);
  }

  // The project folder the browser is confined to (the active workspace's projectPath).
  browserRoot = $state<string | null>(null);
  // Set when the agent rejects/fails a browse while the browser is open, so the UI shows
  // the failure instead of hanging on "Loading…". Cleared on each new browse request.
  browseError = $state<string | null>(null);
  // The file currently open in the read-only viewer. `text` is the decoded UTF-8 contents
  // ('' when binary or a media file). For an image or PDF, `mediaType` is its MIME and
  // `blobUrl` is a blob/object URL of the bytes read inside the session ('' while loading or when
  // over the size cap). Cleared on each new openFile.
  fileView = $state<{ path: string; text: string; mediaType: string; blobUrl: string; truncated: boolean; binary: boolean } | null>(null);
  // Set when the agent fails a readFile while the viewer is open, so the UI shows the
  // failure instead of hanging on "Loading…". Cleared on each new openFile.
  viewError = $state<string | null>(null);
  // Set when the agent rejects a create (e.g. the path is not an existing directory) while
  // the create form is open, so the form shows the failure instead of silently dropping it.
  // Cleared on each new create attempt and on entering the create view.
  createError = $state<string | null>(null);
  // An agent refusal that belongs to no particular view — e.g. parking a workspace with no
  // resumable Claude session. Without somewhere to land, such an error is dropped and the
  // action just appears to do nothing. Shown as a dismissible banner.
  actionError = $state<string | null>(null);
  // Devices a machine says were just enrolled, newest last, each shown until dismissed.
  deviceNotices = $state<DeviceNotice[]>([]);
  // Each machine's grant requests waiting for a decision (AGENT_FEATURES.boxGrants), as it last sent them.
  grantRequests = $state<Record<string, GrantRequest[]>>({});
  // Requests whose decision is on its way, by `<machine id> <request id>`.
  grantDeciding = $state<ReadonlySet<string>>(new Set());
  // The grant history panel: the workspace it is for, and its entries once the agent answered.
  grantHistory = $state<{ machineId: string; workspaceId: string; entries: GrantHistoryEntry[] | null } | null>(null);
  // True while the New-workspace folder picker is open. It shares dirEntries/browseError
  // with the file browser (the two are never open at once) and only needs this flag so an
  // agent `error` is routed to the picker even though the view is still 'create'.
  pickerActive = $state(false);
  // Word-wrap preference for the file viewer, persisted via settings (loaded in start()).
  fileWrap = $state(true);
  shareLinks = $state(false);
  choosyLinks = $state(false);
  groupByProject = $state(false);
  // The stages view (Settings), on top of an agent that has stages: see `supportsStages`.
  stagesView = $state(false);
  // Whether to offer a lead (Settings), on top of an agent that knows one: see `supportsLead`.
  offerLead = $state(false);
  // The project chips on the home list (Settings), and the projects picked with them: a second
  // filter after the folder one. Not persisted: a reload always opens on every project.
  showProjectChips = $state(false);
  pickedProjects = $state<readonly string[]>([]);
  // The language picked in Settings; 'auto' follows the phone.
  languageChoice = $state<LanguageChoice>('auto');
  // Global terminal font size (zoom), persisted via settings (loaded in start()).
  terminalFontSize = $state(TERMINAL_FONT_DEFAULT);
  // The dictation presets (the user's, or the built-in defaults) and the one the mic uses.
  dictationPresets = $state<DictationPreset[]>([...DEFAULT_PRESETS]);
  currentPresetId = $state<string | null>(null);
  // Set by the mic menu's "Add preset…": Settings opens a new preset's form, then clears it.
  addingPreset = $state(false);
  // The machine page, and its key field, Settings opens from the mic's setup explanation.
  dictationKeyFocus = $state<{ machineId: string; provider: DictationProvider } | null>(null);
  // Set by the 🔊 menu's "Choose a voice…": Settings scrolls to its read-aloud section.
  readAloudFocus = $state(false);
  // What became of the last key each machine page sent, per machine and provider.
  dictationKeySaves = $state<Record<string, Partial<Record<DictationProvider, DictationKeySave>>>>({});
  // Project-folder filter on the home list, persisted via settings (loaded in start()).
  // Two independent selections — the live one is whichever `folderFilterMode` names — so
  // focusing on a project for a moment doesn't discard a hide set once.
  folderFilter = $state<string[]>([]);
  folderHidden = $state<string[]>([]);
  folderFilterMode = $state<FilterMode>('only');
  // Whether the home list's parked group is open. Held here rather than in the list so it
  // survives opening a workspace and coming back; deliberately not persisted, so a reload
  // starts collapsed.
  parkedExpanded = $state(false);
  // Each machine's recently ended workspaces (AGENT_FEATURES.endedWorkspaces), by connection id,
  // and whether their group is open, kept like `parkedExpanded`.
  ended = $state<Record<string, EndedWorkspace[]>>({});
  endedExpanded = $state(false);
  // A resume asked of an agent: the workspace opens once it is listed back.
  private pendingResume: { machineId: string; id: string } | null = null;
  // The orchestrators whose children the home list shows (`machineId:id`), kept like
  // `parkedExpanded`: across opening a workspace, not across a reload.
  readonly expandedParents = new SvelteSet<string>();
  // The waiting and done stages the home list shows folded, by stage name, kept like
  // `parkedExpanded`. Every stage starts open.
  readonly collapsedStages = new SvelteSet<string>();
  // Live agent-browser sessions per connection, from the agent's `browserSessions`
  // message. Keyed by the CONNECTION id (this PWA's machine config id), never the
  // agent's self-reported machine id — same routing rule as workspaces.
  browserSessions = $state<Record<string, BrowserSession[]>>({});
  // Connections that have ever sent `browserSessions` (even empty): the browser UI is
  // only offered for these, so an older agent never gets messages it can't parse.
  private browserSupport = $state<Record<string, boolean>>({});
  // Each machine's side channels (media, browser view, log flush), inside its session.
  private readonly sessionChannels = new Map<string, SessionChannels>();
  // Bumped by every media load, so a superseded one (another file, or the same one reopened)
  // never writes its result.
  private mediaLoad = 0;
  private bootLogged = false;
  // The session the browser view is showing (null when the view is closed).
  browserTarget = $state<{ connectionId: string; session: string } | null>(null);
  // Where closeBrowserView returns to (terminal when opened from a workspace, list from home).
  private browserReturnView: View = 'list';
  terminalState = $state<'live' | 'moved'>('live');
  // When true, the terminal grabs focus on mount and pops the soft keyboard. Only a
  // freshly created workspace sets this; opening an existing one leaves it false so the
  // keyboard stays closed (the user is usually reading output, not typing).
  autoFocus = $state(false);
  // A new build has been installed and is waiting; the update bar offers a reload.
  // `incomingBuildLabel` is the slug of that pending build (null if it couldn't be read).
  updateReady = $state(false);
  incomingBuildLabel = $state<string | null>(null);
  // A file handed to the app by the OS "Share" sheet (Android), read from the Cache API
  // at boot. Held until the user, in a session, taps to attach it (or to discard it); then
  // sent via the paste path (sendPutFile). Home surfaces it as a "1 file ready" banner.
  // Android-only: iOS WebKit has no Web Share Target, so nothing populates it there.
  pendingSharedFile = $state<{ name: string; bytes: Uint8Array } | null>(null);
  // The Cache holding the shared file, kept so the entry can be dropped once attached (flush).
  private sharedFileCache: CacheLike | null = null;
  onOutput: ((data: string) => void) | null = null;
  // Called before the store types into the terminal on its own (a stored file's path, a
  // dictation transcript), so the view can drop input state that assumed it owned the line.
  onInjectedInput: (() => void) | null = null;
  // Raw state: the Cancel offer follows it, and identity comparisons need the object itself.
  private voice = $state.raw<{ id: string; machineId: string; outcome: Promise<void>; settled: boolean; settle: (e: Error | null) => void } | null>(null);
  // The dictation the phone threw away, until the agent answers: a cancel the agent could not make
  // (Claude was not listening) leaves Claude typing what it heard, which the user must be told.
  private discardedVoiceId: string | null = null;
  private voiceSeq = 0;
  // Called when the active terminal's machine recovers from a drop, so the view re-attaches
  // (clear stale rows + resend `attach`) and self-heals instead of staying frozen on the last
  // frame. Wired by TerminalView, which owns the terminal dimensions.
  onReattach: (() => void) | null = null;
  // Machines seen offline since they were last online. Lets setStatus fire onReattach only on
  // a real drop-and-recover, not on the first connect (which has nothing stale to re-attach).
  private disconnected = new Set<string>();
  // Adopts the addresses each agent names on its authResult, once each has connected.
  private readonly addressSync = new AddressSync({
    machines: () => this.deps.settings.list(),
    probe: (config) => this.deps.manager.probe(config),
    write: (config) => this.updateMachine(config.id, { addresses: config.addresses }),
    now: () => Date.now(),
  });
  // What each machine's agent says it answers beyond the protocol (authResult `features`).
  private agentFeatures = $state<Record<string, string[]>>({});
  // The dictation keys each machine's operator stored on it, asked for on every connect and kept
  // in memory only: a lost or revoked phone holds none at rest.
  private agentDictationKeys = $state<Record<string, AgentDictationKeys>>({});
  private readonly keySaveTimers = new Map<string, () => void>();
  private keySaveSeq = 0;
  // The open read-aloud player, mirrored from `readAloudPlayer` (null when closed).
  readAloud = $state<{ state: ReadAloudState; position: number; duration: number } | null>(null);
  readAloudNotice = $state<string | null>(null);
  // The voice call under way, as its controls show it.
  call = $state.raw<CallView | null>(null);
  private phoneCall: PhoneCall | null = null;
  // The notice is about a voice that would not speak, so it offers the help for this device:
  // `failed` is the voice answering `synthesis-failed` (an engine the browser lost), `silent`
  // any other failure, which the install steps cover.
  readAloudVoiceHelp = $state<'silent' | 'failed' | null>(null);
  readAloudRate = $state(1);
  // Which voice reads, as picked (the badge shows `readAloudSource`, what a tap will use).
  readAloudVoice = $state<ReadAloudVoiceChoice>(DEFAULT_READ_ALOUD_VOICE);
  private readonly readAloudPlayer: ReadAloud | null = null;
  private readonly audioPlayer: AudioReadAloud | null = null;
  // The reading under way: which player, and its text, for falling back to the phone's voice.
  private reading: { with: ReadAloudSource; text: string; lang: string } | null = null;
  private pendingReply: { machineId: string; workspaceId: string; cancel: () => void } | null = null;
  // Push-to-talk dictation state, mirrored from the SpeechToText controller for the UI.
  dictationState = $state<DictationState>('idle');
  dictationError = $state<string | null>(null);
  // A create we sent and are waiting to see appear in the list, so we can auto-open it.
  private pendingCreate = $state.raw<{ machineId: string; projectPath: string; existingIds: Set<string> } | null>(null);
  private linkOpen: { link: WorkspaceLink; view: View; activeKey: string | null; freshList: boolean; cancel: () => void } | null = null;
  // A workspace link opened in iOS Safari, outside the Home Screen app that holds the pairings.
  heldWorkspaceLink = $state<string | null>(null);
  private started = false;
  private launchLink: WorkspaceLink | null = null;
  // Focuses App's hidden input. iOS only raises the soft keyboard from a user gesture, so
  // the create tap focuses this anchor to open the keyboard now and hold it through the
  // round-trip; the terminal takes focus from it on mount (see App.svelte, TerminalView).
  private keyboardAnchor: (() => void) | null = null;
  // Lazily built on first use so dictation is inert when its adapters aren't wired (tests
  // that omit them, or a build without mic/transcriber support).
  private stt: SpeechToText | null = null;
  // The object URL of the media file (image or PDF) currently shown in the viewer, tracked so
  // it can be revoked when the viewer closes or another file is opened (otherwise the blob leaks).
  private currentBlobUrl: string | null = null;
  // Cancels the running grace timer (null when none is armed).
  private graceCancel: (() => void) | null = null;
  private readonly startTimer: (fn: () => void, ms: number) => () => void;

  constructor(
    private readonly deps: {
      settings: SettingsStore;
      manager: ConnectionManager;
      aggregator: WorkspaceAggregator;
      // Applies the waiting service worker and reloads the page (wired to vite-plugin-pwa's
      // updateSW in main.ts; omitted in tests).
      applyUpdate?: () => void;
      // Speech-to-text adapters (mic + the current preset's transcriber). Omitted in tests that don't exercise
      // dictation; when absent, toggleDictation is a no-op.
      recorder?: AudioRecorder;
      transcriber?: Transcriber;
      // Arms a one-shot timer and returns a canceller (the grace clock). Defaults to
      // setTimeout; tests inject a manual timer for deterministic grace transitions.
      startTimer?: (fn: () => void, ms: number) => () => void;
      // Durable connection-event log, flushed inside each machine's session. Omitted in tests
      // that don't exercise logging; when absent, event recording and flushing are no-ops.
      connectionLog?: ConnectionLog;
      logMeta?: { ua?: string; shell?: string };
      // The phone's own voice, for reading replies aloud; absent where the browser has none.
      speech?: SpeechPort | null;
      // A voice call's two ends on the phone; absent, no call is offered.
      callAudio?: { mic: CallMic; player: PcmPlayer; keepAwake?: () => Promise<HeldLock> };
      // ElevenLabs reading: the provider and the <audio> element it plays through.
      tts?: (TextToSpeech & VoiceCatalog) | null;
      audio?: AudioOutput | null;
      // The oldest agent version this app accepts without a notice; tests inject their own.
      minAgentVersion?: string;
      // Milliseconds since the app was launched (navigation start); logged once as `boot` when
      // the first connect begins, so the time before connecting is measured too.
      sinceLaunch?: () => number;
      deviceKey?: () => Promise<DeviceKeyInfo>;
      replaceDeviceKey?: () => Promise<DeviceKeyInfo>;
      // Asks the owner before a tapped pairing link adds anything, and says why one was refused.
      confirm: (message: string) => boolean;
      alert: (message: string) => void;
      // An id for a machine entry a pairing link adds.
      newId: () => string;
      // This app's origin: a pairing link must name it. Defaults to the page's.
      origin?: string;
    },
  ) {
    if (deps.speech) {
      this.readAloudPlayer = new ReadAloud(deps.speech, () => this.syncReadAloud(), {
        startTimer: (fn, ms) => this.startTimer(fn, ms),
        tick: (fn, ms) => {
          const id = setInterval(fn, ms);
          return () => clearInterval(id);
        },
        now: () => performance.now(),
        onError: (code) => {
          this.readAloudPlayer?.stop();
          this.readAloudNotice = code === 'no-start' ? msg().readAloud.voiceSilent : msg().readAloud.voiceFailed(code);
          this.readAloudVoiceHelp = code === 'synthesis-failed' ? 'failed' : 'silent';
        },
      });
    }
    if (deps.tts && deps.audio) {
      this.audioPlayer = new AudioReadAloud(deps.tts, deps.audio, () => this.syncReadAloud(), {
        tick: (fn, ms) => {
          const id = setInterval(fn, ms);
          return () => clearInterval(id);
        },
        onError: (kind) => this.elevenLabsFailed(kind),
        onVoiceGone: () => {
          this.readAloudNotice = msg().readAloud.voiceGone(elevenLabsVoice(this.readAloudVoice).name, DEFAULT_ELEVENLABS_VOICE.name);
        },
      });
    }
    deps.deviceKey?.().then(
      (info) => (this.deviceKey = info),
      (err: unknown) => this.failDeviceKey(err),
    );
    this.startTimer =
      deps.startTimer ??
      ((fn, ms) => {
        const id = setTimeout(fn, ms);
        return () => clearTimeout(id);
      });
    if (deps.callAudio) {
      let calls = 0;
      this.phoneCall = new PhoneCall({
        ...deps.callAudio,
        send: (machineId, message) => this.send(machineId, message),
        startTimer: this.startTimer,
        newId: () => `call-${Date.now().toString(36)}-${++calls}`,
        now: () => Date.now(),
        onChange: (view) => (this.call = view),
        onFailure: (failure) => (this.actionError = this.callFailure(failure)),
      });
    }
    deps.aggregator.onChange(() => {
      this.workspaces = deps.aggregator.snapshot();
      this.listedMachines = deps.aggregator.listedMachines();
      // Keep the open workspace's metadata (e.g. status) in sync with the agent's
      // broadcasts so the terminal header status picker reflects the live state.
      if (this.active) {
        const fresh = this.workspaces.find(
          (w) => w.machineId === this.active!.machineId && w.id === this.active!.id,
        );
        if (fresh) this.active = fresh;
      }
      this.maybeOpenCreated();
      this.maybeOpenResumed();
      this.settleLinkOpen();
    });
  }

  start(): void {
    this.machines = this.deps.settings.list();
    this.lastMachineId = this.deps.settings.lastMachine();
    this.lastCommand = this.deps.settings.lastCommand();
    this.fileWrap = this.deps.settings.fileWrap();
    this.shareLinks = this.deps.settings.shareLinks();
    this.choosyLinks = this.deps.settings.choosyLinks();
    this.groupByProject = this.deps.settings.groupByProject();
    this.stagesView = this.deps.settings.stagesView();
    this.offerLead = this.deps.settings.offerLead();
    this.showProjectChips = this.deps.settings.showProjectChips();
    this.readAloudRate = this.deps.settings.readAloudRate();
    this.readAloudPlayer?.setRate(this.readAloudRate);
    this.audioPlayer?.setRate(this.readAloudRate);
    this.readAloudVoice = this.deps.settings.readAloudVoice();
    this.languageChoice = this.deps.settings.languageChoice();
    setLanguage(resolveLanguage(this.languageChoice, phoneLanguages()));
    this.terminalFontSize = this.deps.settings.terminalFontSize();
    this.deps.settings.forgetDeviceDictationKeys();
    this.dictationPresets = this.deps.settings.dictationPresets();
    this.currentPresetId = this.deps.settings.currentPresetId();
    this.folderFilter = this.deps.settings.folderFilter();
    this.folderHidden = this.deps.settings.folderHidden();
    this.folderFilterMode = this.deps.settings.folderFilterMode();
    if (this.deps.sinceLaunch && !this.bootLogged) {
      this.bootLogged = true;
      this.deps.connectionLog?.push(null, 'boot', { reason: `${Math.round(this.deps.sinceLaunch())}ms` });
    }
    this.deps.manager.setMachines(this.machines);
    this.pruneDictationKeys();
    this.recomputeGrace();
    this.started = true;
    const launchLink = this.launchLink;
    this.launchLink = null;
    if (launchLink) this.requestWorkspaceOpen(launchLink);
  }

  // The agent took this entry's pairing code: the enrolled device key is all it needs from now on.
  forgetPairing(machineId: string): void {
    this.deps.settings.clearPairing(machineId);
    this.machines = this.deps.settings.list();
  }

  setAgent(machineId: string, agent: { version?: string; features?: string[]; addresses?: string[] } | undefined): void {
    this.addressSync.announce(machineId, agent?.addresses);
    void this.addressSync.run(machineId, 'session');
    this.agentFeatures = { ...this.agentFeatures, [machineId]: agent?.features ?? [] };
    this.dropDictationKeys(machineId);
    if (agent?.features?.includes(AGENT_FEATURES.dictationKeys)) this.send(machineId, { type: 'getDictationKeys' });
    this.requestEnded(machineId);
    this.agentTooOld = { ...this.agentTooOld, [machineId]: agentTooOld(agent?.version, this.deps.minAgentVersion ?? MIN_AGENT_VERSION) };
  }

  setStatus(machineId: string, status: ConnectionStatus): void {
    // A connection rebuilt while online (an entry rewritten) says no `offline` first, but its
    // session is gone all the same.
    const sessionEnded = status === 'offline' || (status === 'connecting' && this.statuses[machineId] === 'online');
    this.statuses[machineId] = status;
    if (status === 'connecting') {
      this.deps.connectionLog?.push(machineId, 'connect');
    }
    if (sessionEnded) {
      this.sessionChannels.get(machineId)?.offline();
      // The agent ends a dictation whose session dropped, but can no longer say so.
      if (this.voice?.machineId === machineId) this.failVoice(this.voice, msg().dictation.connectionDropped);
      this.phoneCall?.offline(machineId);
      this.disconnected.add(machineId);
      const { [machineId]: _dropped, ...rest } = this.machineStats;
      this.machineStats = rest;
      const { [machineId]: _ended, ...ended } = this.ended;
      this.ended = ended;
      if (this.pendingResume?.machineId === machineId) this.pendingResume = null;
      this.agentTooOld = { ...this.agentTooOld, [machineId]: false };
      this.agentFeatures = { ...this.agentFeatures, [machineId]: [] };
      this.dropDictationKeys(machineId);
      const { [machineId]: _asks, ...asks } = this.grantRequests;
      this.grantRequests = asks;
      this.grantDeciding = new Set([...this.grantDeciding].filter((key) => !key.startsWith(`${machineId} `)));
      if (this.grantHistory?.machineId === machineId) this.grantHistory = null;
      for (const provider of DICTATION_KEY_PROVIDERS) {
        if (this.dictationKeySaves[machineId]?.[provider]?.state === 'pending') {
          this.settleKeySave(machineId, provider, { state: 'failed', error: msg().settings.keySaveOffline });
        }
      }
      // A reading already under way needs no connection; only a request waiting on this one is lost.
      if (this.pendingReply?.machineId === machineId) this.cancelPendingReply();
      // The drop may have taken the create's answer with it: Create stops waiting for good.
      if (this.pendingCreate?.machineId === machineId) this.pendingCreate = null;
    } else if (status === 'online') {
      this.reachedOnce[machineId] = true;
      this.deps.connectionLog?.push(machineId, 'online');
      this.flushMachine(machineId);
      // goCreate asked only the machines that were up: one that connects while the form is open
      // is asked now, or its Browse stays disabled.
      if (this.view === 'create') this.askCreateData(machineId);
      this.lastConnectionError[machineId] = undefined;
      // After a drop, the reconnect resyncs the workspace list but never re-attaches the open
      // terminal, leaving it frozen on its last frame. Re-attach it automatically — exactly
      // what the manual refresh button does — so the terminal self-heals. Not once another device
      // took it over: re-attaching would evict that device, and only Take over may do that.
      if (this.disconnected.delete(machineId) && this.active?.machineId === machineId && this.terminalState === 'live') {
        this.onReattach?.();
      }
    }
    this.recomputeGrace();
  }

  // The app came back to the foreground, or the browser regained the network: a moment the
  // phone may reach an address it could not before (Tailscale switched on).
  syncAddresses(trigger: 'visible' | 'network'): void {
    void this.addressSync.runAll(trigger);
  }

  // Reconnect every enabled machine that is idle-offline (the home Reconnect button, plus app
  // refocus / browser `online`). Deliberately **skips machines already `connecting`**: aborting
  // an in-flight attempt to restart it just resets progress on a slow-to-establish path (a phone
  // waking, a slow first open) — the connect-deadline reaps a genuinely stalled one within 10s
  // anyway. Their backoff is reset instead: an attempt left in flight while the app was
  // backgrounded fails right after it returns, and would otherwise wait up to 10s to retry.
  // `manual` distinguishes a user tap from an automatic refocus in the connection log.
  reconnectAll(manual = false): void {
    this.graceElapsed = false;
    this.cancelGraceTimer();
    for (const m of this.machines) {
      const status = this.statuses[m.id];
      if (isConnectable(m) && status === 'connecting') this.deps.manager.resetBackoff(m.id);
      else if (isConnectable(m) && status !== 'online') {
        this.deps.connectionLog?.push(m.id, manual ? 'manual-reconnect' : 'auto-reconnect');
        this.deps.manager.reconnect(m.id);
      }
    }
    this.recomputeGrace();
  }

  // Drives the connect grace clock: while enabled machines exist but none are online, arm a
  // one-shot timer that flips graceElapsed (→ unreachable screen). Cancel and reset it once a
  // machine is online or there are no machines, so the screen self-heals.
  private recomputeGrace(): void {
    const enabled = this.machines.filter(isConnectable);
    const anyOnline = enabled.some((m) => this.statuses[m.id] === 'online');
    if (enabled.length === 0 || anyOnline) {
      this.cancelGraceTimer();
      this.graceElapsed = false;
      return;
    }
    if (!this.graceElapsed && !this.graceCancel) {
      // A known-reachable machine (connected before) gets the longer reconnect grace so its
      // calm "Reconnecting…" isn't cut short; a never-connected machine keeps the short grace
      // before "Can't reach". Duration is fixed at arm time (the guard above prevents re-arming).
      const graceMs = enabled.some((m) => this.reachedOnce[m.id]) ? RECONNECT_GRACE_MS : GRACE_MS;
      this.graceCancel = this.startTimer(() => {
        this.graceCancel = null;
        this.graceElapsed = true;
      }, graceMs);
    }
  }

  private cancelGraceTimer(): void {
    this.graceCancel?.();
    this.graceCancel = null;
  }

  // Probe the active machine's link now (used when the app returns to the foreground). A dead
  // socket is force-closed and reconnected, which then triggers onReattach via setStatus.
  checkActiveLiveness(): void {
    if (this.active) this.deps.manager.checkLiveness(this.active.machineId);
  }

  // iOS suspends a backgrounded PWA, which can leave the socket half-open: probe the link so a
  // dead one reconnects fast, and re-attach for a fresh frame, unless another device took the
  // terminal over (re-attaching would evict it; only Take over may).
  returnToForeground(): void {
    this.checkActiveLiveness();
    if (this.active && this.terminalState === 'live') this.onReattach?.();
  }

  setConnectionError(machineId: string, diagnostic: ConnectionDiagnostic): void {
    const { attempt, retryInMs } = diagnostic;
    const retry = attempt === undefined ? '' : ` [attempt ${attempt}${retryInMs === undefined ? ', giving up' : `, retry in ${retryInMs}ms`}]`;
    this.deps.connectionLog?.push(machineId, 'close', { code: diagnostic.code, reason: diagnostic.message + retry });
    this.lastConnectionError[machineId] = diagnostic;
  }

  logPhase(machineId: string, phase: string, detail: string): void {
    this.deps.connectionLog?.push(machineId, phase, { reason: detail });
  }

  // Records an app-global connectivity event (visibility/network transition) and flushes every
  // online machine, so a foreground/reconnect drains the buffered story of the last drop.
  logConnectivity(kind: string): void {
    this.deps.connectionLog?.push(null, kind);
    for (const m of this.machines) {
      if (this.statuses[m.id] === 'online') this.flushMachine(m.id);
    }
  }

  private flushMachine(machineId: string): void {
    if (!this.deps.connectionLog || !this.machines.some((m) => m.id === machineId)) return;
    void flushConnectionLog({
      log: this.deps.connectionLog,
      machineId,
      send: this.channelsFor(machineId).sendLog,
      meta: this.deps.logMeta,
    });
  }

  private channelsFor(machineId: string): SessionChannels {
    let channels = this.sessionChannels.get(machineId);
    if (!channels) {
      channels = new SessionChannels({
        send: (message) => this.send(machineId, message),
        isOnline: () => this.statuses[machineId] === 'online',
      });
      this.sessionChannels.set(machineId, channels);
    }
    return channels;
  }

  handleMessage(machineId: string, message: AgentMessage): void {
    if (this.channelsFor(machineId).handle(message)) return;
    switch (message.type) {
      case 'output':
        if (this.isActive(machineId, message.workspaceId)) this.onOutput?.(decode(message.data));
        return;
      case 'openUrl':
        if (this.isActive(machineId, message.workspaceId)) {
          this.openRequest = { machineId, workspaceId: message.workspaceId, id: message.id, url: message.url };
        }
        return;
      case 'fileStored':
        // The agent saved a pasted file under the workspace cwd; type its relative path
        // into the terminal at the cursor, exactly like typed input.
        if (this.isActive(machineId, message.workspaceId)) this.injectInput(message.path);
        return;
      case 'callStarted':
        this.phoneCall?.started(machineId, message.id);
        return;
      case 'callAudio':
        this.phoneCall?.audio(machineId, message.id, message.data);
        return;
      case 'callEnded':
        this.phoneCall?.ended(machineId, message.id, message.error);
        return;
      case 'voiceDone': {
        if (message.id === this.discardedVoiceId) {
          this.discardedVoiceId = null;
          if (!message.ok) this.actionError = message.error ?? msg().dictation.claudeVoiceFailed;
          return;
        }
        const voice = this.voice;
        if (voice?.id !== message.id || voice.settled) return;
        if (!message.ok) return this.failVoice(voice, message.error ?? msg().dictation.claudeVoiceFailed);
        // Claude writes the transcript into the line behind the input field's back.
        this.onInjectedInput?.();
        return voice.settle(null);
      }
      case 'lastReply': {
        const pending = this.pendingReply;
        if (pending?.machineId !== machineId || pending.workspaceId !== message.workspaceId) return;
        pending.cancel();
        this.pendingReply = null;
        if (message.text === null) this.readAloudNotice = msg().readAloud.nothingToRead;
        else this.readReply(message.text, replyLanguage(message.text, language()));
        return;
      }
      case 'detached':
        if (this.isActive(machineId, message.workspaceId) && message.reason === 'opened-elsewhere') {
          this.terminalState = 'moved';
          this.openRequest = null;
        }
        return;
      case 'closed':
        if (this.isActive(machineId, message.workspaceId)) this.back();
        this.requestEnded(machineId);
        return;
      case 'ended':
        this.ended = { ...this.ended, [machineId]: message.workspaces };
        return;
      case 'workspaces':
        this.claudeVoiceOn = { ...this.claudeVoiceOn, [machineId]: message.claudeVoice === true };
        if (this.linkOpen && linkedMachine(this.machines, this.linkOpen.link)?.id === machineId) {
          this.linkOpen.freshList = true;
          this.settleLinkOpen();
        }
        return;
      case 'recentPaths':
        this.recentPaths = { ...this.recentPaths, [machineId]: message.paths };
        return;
      case 'stats': {
        this.machineStats = { ...this.machineStats, [machineId]: message.stats };
        const kills = message.stats.limit?.oomKills;
        // A counter below the baseline means the cgroup was recreated; re-baseline rather
        // than let a negative delta read as a permanent all-clear.
        if (kills !== undefined && (this.oomBaseline[machineId] ?? Infinity) > kills) {
          this.oomBaseline[machineId] = kills;
        }
        return;
      }
      case 'launchers':
        this.machineLaunchers = { ...this.machineLaunchers, [machineId]: { detected: message.detected, custom: message.custom } };
        return;
      case 'dictationKeys': {
        if (!(this.agentFeatures[machineId] ?? []).includes(AGENT_FEATURES.dictationKeys)) return;
        const keys: AgentDictationKeys = {};
        if (message.elevenlabs) keys.elevenlabs = message.elevenlabs;
        if (message.openrouter) keys.openrouter = message.openrouter;
        this.agentDictationKeys = { ...this.agentDictationKeys, [machineId]: keys };
        return;
      }
      case 'dictationKeySet': {
        // Even a late answer to an earlier save changed the file, so what the page shows is asked again.
        if (message.ok) this.send(machineId, { type: 'getDictationKeys' });
        const save = this.dictationKeySaves[machineId]?.[message.provider];
        if (save?.state !== 'pending' || save.id !== message.id) return;
        this.settleKeySave(
          machineId,
          message.provider,
          message.ok ? { state: save.removing ? 'removed' : 'saved' } : { state: 'failed', error: message.error || msg().settings.keySaveRefused },
        );
        return;
      }
      case 'keyterms':
        this.machineKeyterms = { ...this.machineKeyterms, [machineId]: message.keyterms };
        return;
      case 'roots':
        this.machineRoots = { ...this.machineRoots, [machineId]: message.roots };
        return;
      case 'browserSessions':
        this.browserSessions = { ...this.browserSessions, [machineId]: message.sessions };
        this.browserSupport = { ...this.browserSupport, [machineId]: true };
        return;
      case 'dirEntries':
        this.dirEntries = { path: message.path, subdirs: message.subdirs, files: message.files };
        this.browseError = null;
        return;
      case 'fileContents':
        // Text/binary only — images, PDFs and audio are read in chunks as media (openFile).
        this.fileView = {
          path: message.path,
          text: message.binary ? '' : decode(message.data),
          mediaType: '',
          blobUrl: '',
          truncated: message.truncated,
          binary: message.binary,
        };
        this.viewError = null;
        return;
      case 'grantRequests':
        this.grantRequests = { ...this.grantRequests, [machineId]: message.requests };
        if (this.grantHistory?.machineId === machineId) this.send(machineId, { type: 'grantHistory', workspaceId: this.grantHistory.workspaceId });
        return;
      case 'grantHistory':
        if (this.grantHistory?.machineId === machineId && this.grantHistory.workspaceId === message.workspaceId) this.grantHistory = { ...this.grantHistory, entries: message.entries };
        return;
      case 'grantDecided': {
        const next = new Set(this.grantDeciding);
        next.delete(`${machineId} ${message.id}`);
        this.grantDeciding = next;
        if (!message.ok) this.actionError = message.error ?? msg().app.grantAsk.notApplied;
        return;
      }
      case 'deviceEnrolled': {
        const machine = this.machines.find((m) => m.id === machineId)?.name ?? machineId;
        this.deviceNotices = [...this.deviceNotices, { machine, id: message.id, name: message.name, at: message.at }];
        return;
      }
      case 'error':
        // `bad_message` means an older agent rejected a client message it doesn't understand
        // (e.g. the heartbeat `ping` during a version-skew rollout). That's protocol noise,
        // not a failed user action, so don't surface it in any view.
        if (message.code === 'bad_message') return;
        if (this.pendingResume?.machineId === machineId) this.pendingResume = null;
        // The agent reports failures (e.g. a rejected/unreadable path) as a generic error;
        // surface it in whichever view is waiting so it doesn't hang or vanish silently.
        // On the create form (the folder picker over it too), a pending create owns the error:
        // otherwise its Create would wait on an answer that already came.
        if (this.view === 'create' && this.pendingCreate) {
          this.pendingCreate = null;
          this.createError = agentErrorText(message);
        } else if (this.view === 'browser' || this.pickerActive) this.browseError = message.message;
        else if (this.view === 'viewer') this.viewError = message.message;
        else this.actionError = agentErrorText(message);
        return;
      default:
        return;
    }
  }

  // Ids repeat across machines (`<folder>-<n>`), so the open workspace is named by both.
  isActive(machineId: string, workspaceId: string): boolean {
    return this.active?.machineId === machineId && this.active.id === workspaceId;
  }

  open(workspace: Workspace, focus = false): void {
    if (!this.isActive(workspace.machineId, workspace.id)) {
      this.closeReadAloud();
      this.hangUp();
      this.openRequest = null;
    }
    this.active = workspace;
    this.terminalState = 'live';
    this.autoFocus = focus;
    this.view = 'terminal';
  }

  // The workspaces the home list shows, in its order: the folder filter, then the project chips.
  get visibleWorkspaces(): Workspace[] {
    return this.folderVisible.filter((ws) => !this.isHiddenByChips(ws));
  }

  private get folderVisible(): Workspace[] {
    const selected = new Set(this.folderFilterMode === 'hide' ? this.folderHidden : this.folderFilter);
    return filterWorkspaces(this.workspaces, this.machines, selected, this.folderFilterMode);
  }

  // The workspaces the chips hide that are waiting on the user, so the list can say so.
  get hiddenNeedingYou(): number {
    return this.folderVisible.filter((ws) => needsYou(ws) && this.isHiddenByChips(ws)).length;
  }

  get nextWorkspace(): Workspace | null {
    if (!this.active) return null;
    const labelOf = this.groupByProject ? (ws: Workspace) => projectFolderLabel(this.machines, ws) : null;
    return nextWorkspace(this.visibleWorkspaces, this.active, labelOf, this.stagesView);
  }

  openNext(): void {
    const next = this.nextWorkspace;
    if (next) this.open(next);
  }

  // Read an OS-shared file out of the Cache API (stashed by the share-target SW helper) and
  // hold it as pending. Called once at boot; `cache` is null when the Cache API is absent or
  // no share happened, in which case this is a clean no-op. The read is non-destructive — the
  // cache entry is removed only when the file is attached (flush) — so it survives a re-open
  // before attaching, and two boots can't race to delete a just-stashed entry.
  async loadSharedFile(cache: CacheLike | null): Promise<void> {
    if (!cache) return;
    this.sharedFileCache = cache;
    this.pendingSharedFile = await readSharedFile(cache);
  }

  // Send the pending shared file to the active workspace, on the user's tap only: the share
  // target cannot prove a file came from the OS share sheet (a page that hides its referrer can
  // POST one too), so nothing is uploaded until the user has seen what and where. Needs the
  // machine online (the putFile needs a live socket to get its fileStored reply). On success
  // the cache entry is dropped so it isn't offered again next boot.
  attachSharedFile(): void {
    const shared = this.pendingSharedFile;
    if (!shared || !this.active || this.statuses[this.active.machineId] !== 'online') return;
    // The cache entry is the only copy; keep it (and the banner) if the send was refused,
    // e.g. the file is over the upload cap. Otherwise the bytes would be gone for good.
    if (!this.sendPutFile(shared.name, shared.bytes)) return;
    this.dropSharedFile();
  }

  discardSharedFile(): void {
    this.dropSharedFile();
  }

  private dropSharedFile(): void {
    this.pendingSharedFile = null;
    if (this.sharedFileCache) void consumeSharedFile(this.sharedFileCache);
  }

  attach(cols: number, rows: number): void {
    if (this.active) this.send(this.active.machineId, { type: 'attach', workspaceId: this.active.id, cols, rows });
  }

  // Re-claim a workspace that was opened on another device: re-attaching evicts the other
  // viewer (the agent's registry is last-attach-wins), so we just flip back to live and
  // resend attach with the terminal's current size.
  takeOver(cols: number, rows: number): void {
    this.terminalState = 'live';
    this.attach(cols, rows);
  }

  sendInput(data: string): void {
    if (this.active) this.send(this.active.machineId, { type: 'input', workspaceId: this.active.id, data: encode(data) });
  }

  private injectInput(data: string): void {
    this.onInjectedInput?.();
    this.sendInput(data);
  }

  // Upload an attached file to the active workspace. The agent saves it under the workspace's
  // .tmp/files/ and replies with `fileStored`, which types the saved path into the terminal.
  // The size check lives here rather than at the call sites because paste, the file picker
  // and the share target all funnel through this one method.
  // Returns whether the file was actually sent, so a caller holding the only copy (the
  // share-target cache) knows not to discard it on a refusal.
  sendPutFile(name: string, bytes: Uint8Array): boolean {
    if (!this.active) return false;
    const tooLarge = checkUploadSize(bytes.byteLength);
    if (tooLarge) {
      this.actionError = tooLarge;
      return false;
    }
    this.send(this.active.machineId, { type: 'putFile', workspaceId: this.active.id, name, data: bytesToBase64(bytes) });
    return true;
  }

  // A Claude voice dictation, streamed as it is spoken: the agent plays the audio into the
  // machine's virtual mic while holding space, and Claude Code itself writes the transcript into
  // the prompt, so nothing is typed from here. The wait after the end is bounded because an
  // agent that predates `voiceStart` answers `bad_message`, which is deliberately silent.
  readonly voiceLink: VoiceLink = {
    begin: () => {
      const active = this.active;
      if (!active) throw new Error(msg().dictation.openWorkspaceFirst);
      this.voice?.settle(new Error(msg().dictation.superseded));
      this.discardedVoiceId = null;
      const id = `voice-${Date.now().toString(36)}-${++this.voiceSeq}`;
      let settleOutcome!: (e: Error | null) => void;
      const outcome = new Promise<void>((resolve, reject) => (settleOutcome = (e) => (e ? reject(e) : resolve())));
      outcome.catch(() => undefined);
      const voice = {
        id,
        machineId: active.machineId,
        outcome,
        settled: false,
        settle: (e: Error | null) => {
          if (voice.settled) return;
          voice.settled = true;
          settleOutcome(e);
        },
      };
      this.voice = voice;
      this.send(active.machineId, { type: 'voiceStart', workspaceId: active.id, id });
    },
    chunk: (pcm) => {
      const voice = this.voice;
      if (voice && !voice.settled) this.send(voice.machineId, { type: 'voiceChunk', id: voice.id, data: bytesToBase64(pcm) });
    },
    // The phone drops the dictation at once; whatever the agent answers about it is ignored.
    cancel: () => {
      const voice = this.voice;
      if (!voice) return;
      this.voice = null;
      if (!voice.settled) {
        this.send(voice.machineId, { type: 'voiceCancel', id: voice.id });
        this.discardedVoiceId = voice.id;
      }
      voice.settle(null);
      // Claude rewrites the line behind the input field's back.
      this.onInjectedInput?.();
    },
    finish: async () => {
      const voice = this.voice;
      if (!voice) throw new Error(msg().dictation.noneInProgress);
      if (!voice.settled) this.send(voice.machineId, { type: 'voiceEnd', id: voice.id });
      const timer = setTimeout(() => {
        // The agent may still be dictating, so the line is no longer the field's.
        this.onInjectedInput?.();
        voice.settle(new Error(msg().dictation.agentLacksVoice));
      }, VOICE_REPLY_MS);
      try {
        await voice.outcome;
      } finally {
        clearTimeout(timer);
        if (this.voice === voice) this.voice = null;
      }
    },
  };

  // A failure can come while the user is still talking: stop the recording at once.
  private failVoice(voice: NonNullable<TarfaStore['voice']>, error: string): void {
    if (voice.settled) return;
    voice.settle(new Error(error));
    this.stt?.abort(error);
  }

  // Toggle dictation: first tap records, second stops and transcribes; the transcript is
  // inserted at the terminal via the normal input path (no auto-submit). No-op when the
  // dictation adapters aren't wired.
  toggleDictation(): Promise<void> {
    return this.speech()?.toggle() ?? Promise.resolve();
  }

  // Throw the recording away: nothing is transcribed or typed.
  cancelDictation(): void {
    this.stt?.cancel();
  }

  // Whether a Claude voice dictation under way can be thrown away: an agent that does not take
  // `voiceCancel` would drop it, and Claude would type what it heard. A clip can always be.
  get voiceCancellable(): boolean {
    const voice = this.voice;
    return !voice || (this.agentFeatures[voice.machineId] ?? []).includes(AGENT_FEATURES.voiceCancel);
  }

  // Dismiss a dictation error (the error banner's ✕), returning the mic to idle.
  dismissDictationError(): void {
    this.stt?.dismiss();
  }

  dismissActionError(): void {
    this.actionError = null;
  }

  get grantAsks(): GrantAsk[] {
    return Object.entries(this.grantRequests).flatMap(([machineId, requests]) => {
      const machine = this.machines.find((m) => m.id === machineId)?.name ?? machineId;
      return requests.map((request) => ({
        machineId,
        machine,
        workspace: this.workspaces.find((w) => w.machineId === machineId && w.id === request.workspaceId)?.name ?? request.workspaceId,
        request,
        deciding: this.grantDeciding.has(`${machineId} ${request.id}`),
      }));
    });
  }

  /** The open workspace's waiting grant request, if it has one. */
  get activeGrantAsk(): GrantAsk | null {
    const active = this.active;
    if (!active) return null;
    return this.grantAsks.find((ask) => ask.machineId === active.machineId && ask.request.workspaceId === active.id) ?? null;
  }

  /** Whether the open workspace's agent can tell its grant history. */
  get canShowGrantHistory(): boolean {
    const active = this.active;
    return !!active?.box && (this.agentFeatures[active.machineId] ?? []).includes(AGENT_FEATURES.boxGrants);
  }

  openGrantHistory(): void {
    const active = this.active;
    if (!active) return;
    this.grantHistory = { machineId: active.machineId, workspaceId: active.id, entries: null };
    this.send(active.machineId, { type: 'grantHistory', workspaceId: active.id });
  }

  closeGrantHistory(): void {
    this.grantHistory = null;
  }

  decideGrant(ask: GrantAsk, approve: boolean): void {
    const key = `${ask.machineId} ${ask.request.id}`;
    if (this.grantDeciding.has(key)) return;
    this.grantDeciding = new Set([...this.grantDeciding, key]);
    this.send(ask.machineId, { type: 'decideGrant', id: ask.request.id, approve });
  }

  dismissDeviceNotice(notice: DeviceNotice): void {
    this.deviceNotices = this.deviceNotices.filter((n) => n !== notice);
  }

  // The vocabulary a dictation request carries: every connected machine's list, unioned.
  // Read at transcription time, so a vocabulary arriving with a later reconnect is picked up.
  keyterms(): string[] {
    return mergeKeyterms(this.machineKeyterms);
  }

  private speech(): SpeechToText | null {
    if (this.stt) return this.stt;
    const { recorder, transcriber } = this.deps;
    if (!recorder || !transcriber) return null;
    this.stt = new SpeechToText(
      recorder,
      transcriber,
      (text) => this.injectInput(text),
      () => {
        this.dictationState = this.stt?.state ?? 'idle';
        this.dictationError = this.stt?.error ?? null;
      },
    );
    return this.stt;
  }

  resize(cols: number, rows: number): void {
    if (this.active) this.send(this.active.machineId, { type: 'resize', workspaceId: this.active.id, cols, rows });
  }

  // `waiting` is the "Waiting" pick: `working` with the turn held as over (supportsWaiting).
  setWorkspaceStatus(status: WorkspaceStatus | 'waiting'): void {
    if (this.active) {
      this.send(this.active.machineId, {
        type: 'setStatus',
        workspaceId: this.active.id,
        ...(status === 'waiting' ? { status: 'working', waiting: true } : { status }),
      });
    }
  }

  setWorkspaceStage(name: string): void {
    if (this.active) this.send(this.active.machineId, { type: 'setStage', workspaceId: this.active.id, stage: name });
  }

  supportsStages(machineId: string): boolean {
    return this.stagesView && (this.agentFeatures[machineId] ?? []).includes(AGENT_FEATURES.stages);
  }

  supportsWaiting(machineId: string): boolean {
    return (this.agentFeatures[machineId] ?? []).includes(AGENT_FEATURES.setWaiting);
  }

  supportsBoxes(machineId: string): boolean {
    return (this.agentFeatures[machineId] ?? []).includes(AGENT_FEATURES.boxes);
  }

  supportsLead(machineId: string): boolean {
    return this.offerLead && (this.agentFeatures[machineId] ?? []).includes(AGENT_FEATURES.lead);
  }

  // Only Claude Code can lead (the skill and the call are its own), never a boxed one; a workspace that already leads can always stop, the setting off or not.
  get canLead(): boolean {
    const { active } = this;
    return !!active && (!!active.lead || (this.supportsLead(active.machineId) && !active.box && runsClaude(active.command)));
  }

  setWorkspaceLead(lead: boolean): void {
    if (this.active) this.send(this.active.machineId, { type: 'setLead', workspaceId: this.active.id, lead });
  }

  setWorkspaceUrgent(urgent: boolean): void {
    if (this.active) {
      this.send(this.active.machineId, {
        type: 'setUrgent',
        workspaceId: this.active.id,
        urgent,
      });
    }
  }

  closeActive(): void {
    if (this.active) {
      this.hangUp();
      this.send(this.active.machineId, { type: 'close', workspaceId: this.active.id });
      this.closeReadAloud();
      this.active = null;
      this.view = 'list';
    }
  }

  // Closes a workspace from the list, without attaching it.
  close(ws: Workspace): void {
    if (ws.machineId === this.active?.machineId && ws.id === this.active.id) return this.closeActive();
    this.send(ws.machineId, { type: 'close', workspaceId: ws.id });
  }

  // Moves a workspace to a stage from the list, without attaching it.
  setStage(ws: Workspace, name: string): void {
    this.send(ws.machineId, { type: 'setStage', workspaceId: ws.id, stage: name });
  }

  get canReadAloud(): boolean {
    const active = this.active;
    const canSpeak = !!this.readAloudPlayer || this.readAloudSource === 'elevenlabs';
    return canSpeak && !!active && runsClaude(active.command) && (this.agentFeatures[active.machineId] ?? []).includes(AGENT_FEATURES.lastReply);
  }

  // What a 🔊 tap reads with now: ElevenLabs only when picked and the attached machine holds a key.
  get readAloudSource(): ReadAloudSource {
    return effectiveSource(this.readAloudVoice, !!this.audioPlayer && !!this.dictationKey('elevenlabs'));
  }

  // Whether the 🔊 menu may offer ElevenLabs at all (the browser can play its audio).
  get canReadWithElevenLabs(): boolean {
    return !!this.audioPlayer;
  }

  setReadAloudSource(source: ReadAloudSource): void {
    this.saveReadAloudVoice({ ...this.readAloudVoice, source });
  }

  setElevenLabsVoice(voice: ElevenLabsVoice | null): void {
    this.saveReadAloudVoice({ ...this.readAloudVoice, voice });
  }

  private saveReadAloudVoice(choice: ReadAloudVoiceChoice): void {
    this.readAloudVoice = choice;
    this.deps.settings.setReadAloudVoice(choice);
  }

  // A call needs Claude Code on a machine set up for it; a box has no sound devices.
  get canCall(): boolean {
    const active = this.active;
    return !!this.phoneCall && !!active && !active.box && runsClaude(active.command) && (this.agentFeatures[active.machineId] ?? []).includes(AGENT_FEATURES.voiceCall);
  }

  // Runs inside the 📞 tap, which is what lets the phone play Claude's voice.
  startCall(): void {
    const active = this.active;
    if (!this.canCall || !active) return;
    this.closeReadAloud();
    this.actionError = null;
    void this.phoneCall?.start(active.machineId, active.id);
  }

  callVisible(): void {
    this.phoneCall?.visible();
  }

  toggleCallMute(): void {
    this.phoneCall?.toggleMute();
  }

  toggleCallSpeaker(): void {
    void this.phoneCall?.toggleSpeaker();
  }

  hangUp(): void {
    this.phoneCall?.hangUp();
  }

  private callFailure(failure: CallFailure): string {
    switch (failure.kind) {
      case 'microphone':
        return msg().dictation.microphoneBlocked;
      case 'no-answer':
        return msg().call.noAnswer;
      case 'dropped':
        return msg().call.dropped;
      case 'agent':
        return failure.message;
    }
  }

  // Asks the active workspace's agent for Claude's last reply, which the player reads once it
  // arrives. Called from the 🔊 tap, which is what lets the voice speak later.
  startReadAloud(): void {
    const active = this.active;
    if (!this.canReadAloud || !active) return;
    this.closeReadAloud();
    // After the close, whose cancel would drop it. Both voices: the phone's is the fallback.
    this.deps.speech?.unlock();
    if (this.readAloudSource === 'elevenlabs') this.deps.audio?.unlock();
    const cancel = this.startTimer(() => {
      this.pendingReply = null;
      this.readAloudNotice = msg().readAloud.noAnswer;
    }, READ_ALOUD_REPLY_MS);
    this.pendingReply = { machineId: active.machineId, workspaceId: active.id, cancel };
    this.send(active.machineId, { type: 'lastReply', workspaceId: active.id });
  }

  // The key is read once, here: nothing after the request needs it, so a reading goes on when the
  // machine drops and its keys with it.
  private readReply(text: string, lang: string): void {
    const key = this.dictationKey('elevenlabs');
    if (this.readAloudSource === 'elevenlabs' && this.audioPlayer && key) {
      this.reading = { with: 'elevenlabs', text, lang };
      this.audioPlayer.start(text, lang, { key, voice: elevenLabsVoice(this.readAloudVoice) });
      return;
    }
    this.reading = { with: 'device', text, lang };
    this.readAloudPlayer?.start(text, lang);
  }

  private elevenLabsFailed(kind: AudioReadAloudFailure): void {
    const reading = this.reading;
    const reason = msg().readAloud.failures[kind];
    if (!this.readAloudPlayer || !reading) {
      this.reading = null;
      this.readAloudNotice = msg().readAloud.elevenLabsFailedAlone(reason);
      return;
    }
    this.reading = { ...reading, with: 'device' };
    this.readAloudNotice = msg().readAloud.elevenLabsFailed(reason);
    this.readAloudPlayer.start(reading.text, reading.lang);
  }

  private get currentPlayer(): ReadAloud | AudioReadAloud | null {
    return this.reading?.with === 'elevenlabs' ? this.audioPlayer : this.readAloudPlayer;
  }

  toggleReadAloud(): void {
    this.currentPlayer?.toggle();
  }

  setReadAloudRate(rate: number): void {
    this.readAloudRate = rate;
    this.deps.settings.setReadAloudRate(rate);
    this.readAloudPlayer?.setRate(rate);
    this.audioPlayer?.setRate(rate);
  }

  skipReadAloud(seconds: number): void {
    this.currentPlayer?.skip(seconds);
  }

  closeReadAloud(): void {
    this.cancelPendingReply();
    this.readAloudNotice = null;
    this.readAloudVoiceHelp = null;
    this.reading = null;
    if (this.readAloudPlayer && this.readAloudPlayer.state !== 'idle') this.readAloudPlayer.stop();
    if (this.audioPlayer && this.audioPlayer.state !== 'idle') this.audioPlayer.stop();
  }

  private cancelPendingReply(): void {
    this.pendingReply?.cancel();
    this.pendingReply = null;
  }

  dismissReadAloudNotice(): void {
    this.readAloudNotice = null;
    this.readAloudVoiceHelp = null;
  }

  private syncReadAloud(): void {
    const player = this.currentPlayer;
    this.readAloud = !player || player.state === 'idle' ? null : { state: player.state, position: player.position, duration: player.duration };
  }

  // The ElevenLabs account Settings lists voices from: the open workspace's machine if it holds a
  // key, else the first machine that does. Listing spends no credit, so no billing rule is at stake.
  private catalogKey(): { key: string; machine: string } | null {
    const active = this.active ? this.machines.find((m) => m.id === this.active!.machineId) : undefined;
    const candidates = active ? [active, ...this.machines] : this.machines;
    for (const m of candidates) {
      const key = this.agentDictationKeys[m.id]?.elevenlabs;
      if (key) return { key, machine: m.name };
    }
    return null;
  }

  get elevenLabsCatalogMachine(): string | null {
    return this.catalogKey()?.machine ?? null;
  }

  async listElevenLabsVoices(signal?: AbortSignal): Promise<ListedVoice[]> {
    const source = this.catalogKey();
    if (!source || !this.deps.tts) return [];
    return this.deps.tts.listVoices(source.key, signal);
  }

  previewElevenLabsVoice(url: string, signal?: AbortSignal): Promise<Blob> {
    if (!this.deps.tts) return Promise.reject(new Error('no ElevenLabs'));
    return this.deps.tts.preview(url, signal);
  }

  // From the 🔊 menu: Settings, at its read-aloud section.
  openReadAloudSettings(): void {
    this.back();
    this.readAloudFocus = true;
    this.view = 'settings';
  }

  // The card was opened or dismissed. Named by id: a tap on a card a newer page has just replaced
  // must not clear the newer one.
  answerOpenRequest(id: string): void {
    const request = this.openRequest;
    if (request?.id !== id) return;
    this.openRequest = null;
    this.send(request.machineId, { type: 'openUrlDone', workspaceId: request.workspaceId, id });
  }

  back(): void {
    this.closeReadAloud();
    this.hangUp();
    // Not answered: the agent shows it again on the next attach.
    this.openRequest = null;
    this.grantHistory = null;
    if (this.active) this.send(this.active.machineId, { type: 'detach', workspaceId: this.active.id });
    this.active = null;
    this.view = 'list';
  }

  goSettings(): void {
    this.view = 'settings';
  }

  private askCreateData(machineId: string): void {
    this.send(machineId, { type: 'getRecentPaths' });
    this.send(machineId, { type: 'listRoots' });
    this.send(machineId, { type: 'listLaunchers' });
  }

  forgetLauncher(machineId: string, command: string): void {
    this.send(machineId, { type: 'forgetLauncher', command });
  }

  goCreate(): void {
    for (const m of this.machines) this.askCreateData(m.id);
    this.dirEntries = null;
    this.createError = null;
    this.pendingCreate = null;
    this.view = 'create';
  }

  // Leaving the create form returns you where you opened it from: the terminal when it was
  // reached from a workspace's menu, the list otherwise. No detach — the terminal was only
  // unmounted, and the agent keeps a single attachment per connection (same as openBrowser).
  cancelCreate(): void {
    if (this.active) this.view = 'terminal';
    else this.back();
  }

  browse(machineId: string, path: string): void {
    this.send(machineId, { type: 'browseDir', path });
  }

  openBrowser(): void {
    if (!this.active) return;
    this.browserRoot = this.active.projectPath;
    this.dirEntries = null;
    this.browseError = null;
    this.browse(this.active.machineId, this.active.projectPath);
    this.view = 'browser';
  }

  browseInto(path: string): void {
    if (!this.active) return;
    this.browseError = null;
    this.browse(this.active.machineId, path);
  }

  closeBrowser(): void {
    this.view = 'terminal';
  }

  supportsBrowser(connectionId: string): boolean {
    return this.machines.some((m) => m.id === connectionId) && this.browserSupport[connectionId] === true;
  }

  // Session names attached to this workspace (session name === workspace id rule).
  browserSessionsFor(workspace: Workspace): string[] {
    const sessions = this.browserSessions[workspace.machineId] ?? [];
    const peers = this.workspaces.filter((w) => w.machineId === workspace.machineId);
    return joinBrowserSessions(sessions, peers).attached.get(workspace.id) ?? [];
  }

  // Sessions matching no workspace (e.g. a home-level per-site login like `github`), across
  // every connection, for the home list's per-machine bucket.
  unattachedBrowserSessions(): { connectionId: string; name: string }[] {
    const out: { connectionId: string; name: string }[] = [];
    for (const [connectionId, sessions] of Object.entries(this.browserSessions)) {
      const peers = this.workspaces.filter((w) => w.machineId === connectionId);
      for (const name of joinBrowserSessions(sessions, peers).unattached) {
        out.push({ connectionId, name });
      }
    }
    return out;
  }

  startBrowser(connectionId: string, workspaceId: string): void {
    this.send(connectionId, { type: 'startBrowser', workspaceId });
  }

  openBrowserView(connectionId: string, session: string): void {
    this.browserReturnView = this.view;
    this.browserTarget = { connectionId, session };
    this.view = 'browserView';
  }

  closeBrowserView(): void {
    this.browserTarget = null;
    this.view = this.browserReturnView;
  }

  // Leaving after a closeSession: re-list the connection so the agent's fresh
  // browserSessions (without the closed session) replaces the stale chip.
  browserSessionClosed(): void {
    if (this.browserTarget) this.send(this.browserTarget.connectionId, { type: 'list' });
    this.closeBrowserView();
  }

  // Builds the viewer-scoped stream for the open browser target. The caller (BrowserView)
  // owns its lifecycle: open() on mount, close() on unmount, open() again to retry.
  openBrowserStream(
    handlers: Omit<BrowserStreamDeps, 'url' | 'socketFactory'>,
  ): BrowserStream | null {
    const target = this.browserTarget;
    if (!target) return null;
    if (!this.machines.some((m) => m.id === target.connectionId)) return null;
    // A stream inside the session; the session factory takes the session name as its URL.
    return new BrowserStream({
      url: target.session,
      socketFactory: this.channelsFor(target.connectionId).browser.socketFactory,
      ...handlers,
    });
  }

  // The New-workspace folder picker. It reuses browse()/dirEntries but stays on the 'create'
  // view: the picker is rendered inside CreateWorkspace so the form draft survives.
  // pickerActive routes agent errors here while it is open; the picker drives the actual
  // browsing through pickerBrowse (starting from the machine's reported roots).
  openFolderPicker(): void {
    this.dirEntries = null;
    this.browseError = null;
    this.pickerActive = true;
  }

  pickerBrowse(machineId: string, path: string): void {
    this.browseError = null;
    this.browse(machineId, path);
  }

  // Create `name` inside `parent` on the agent. The reply is a `dirEntries` for the new
  // folder, so the existing dirEntries handling browses into it (no extra client step).
  pickerMakeDir(machineId: string, parent: string, name: string): void {
    this.browseError = null;
    this.send(machineId, { type: 'makeDir', parent, name });
  }

  closeFolderPicker(): void {
    this.pickerActive = false;
  }

  openFile(path: string): void {
    if (!this.active) return;
    this.revokeBlobUrl();
    this.cancelMediaLoad();
    this.viewError = null;
    // Images, PDFs, and audio are loaded as bytes in chunks inside the session — show the viewer
    // now, load the bytes async. Everything else is requested as text/binary over the WS.
    const mediaType = imageMediaType(path) || pdfMediaType(path) || audioMediaType(path);
    if (mediaType) {
      this.fileView = { path, text: '', mediaType, blobUrl: '', truncated: false, binary: false };
      this.view = 'viewer';
      void this.loadBlobFile(path, mediaType);
    } else {
      this.fileView = null;
      this.send(this.active.machineId, { type: 'readFile', path });
      this.view = 'viewer';
    }
  }

  // Loads a media file's bytes (image, PDF, or audio) in chunks inside the session and exposes
  // them as an object URL. Guards against a newer openFile superseding this load.
  private async loadBlobFile(path: string, mediaType: string): Promise<void> {
    const machine = this.machines.find((m) => m.id === this.active?.machineId);
    if (!machine) return;
    const load = (this.mediaLoad += 1);
    const current = () => load === this.mediaLoad && this.fileView?.path === path;
    try {
      const read = await this.channelsFor(machine.id).media.read(path);
      if (!current()) return;
      if (read.result === 'too-large') {
        this.fileView = { path, text: '', mediaType, blobUrl: '', truncated: true, binary: false };
        return;
      }
      if (read.result !== 'ok') {
        this.viewError = msg().errors.media[read.result];
        return;
      }
      const objectUrl = URL.createObjectURL(read.blob);
      if (!current()) {
        URL.revokeObjectURL(objectUrl);
        return;
      }
      this.currentBlobUrl = objectUrl;
      this.fileView = { path, text: '', mediaType, blobUrl: objectUrl, truncated: false, binary: false };
    } catch {
      if (current()) this.viewError = msg().errors.mediaFailed;
    }
  }

  // Stops a media transfer nobody will look at, so it does not keep squatting the
  // session ahead of terminal output.
  private cancelMediaLoad(): void {
    this.mediaLoad += 1;
    for (const channels of this.sessionChannels.values()) channels.media.cancel();
  }

  private revokeBlobUrl(): void {
    if (this.currentBlobUrl) {
      URL.revokeObjectURL(this.currentBlobUrl);
      this.currentBlobUrl = null;
    }
  }

  closeViewer(): void {
    this.revokeBlobUrl();
    this.cancelMediaLoad();
    this.view = 'browser';
  }

  showImageNeighbor(dir: -1 | 1): void {
    if (!this.dirEntries || !this.fileView) return;
    const next = neighbor(imageFiles(this.dirEntries.files), this.fileView.path, dir);
    if (next) this.openFile(next);
  }

  get imagePosition(): { index: number; count: number } | null {
    if (!this.dirEntries || !this.fileView) return null;
    return position(imageFiles(this.dirEntries.files), this.fileView.path);
  }

  showAudioNeighbor(dir: -1 | 1): void {
    if (!this.dirEntries || !this.fileView) return;
    const next = neighbor(audioFiles(this.dirEntries.files), this.fileView.path, dir);
    if (next) this.openFile(next);
  }

  get audioPosition(): { index: number; count: number } | null {
    if (!this.dirEntries || !this.fileView) return null;
    return position(audioFiles(this.dirEntries.files), this.fileView.path);
  }

  setFileWrap(on: boolean): void {
    this.fileWrap = on;
    this.deps.settings.setFileWrap(on);
  }

  setGroupByProject(on: boolean): void {
    this.groupByProject = on;
    this.deps.settings.setGroupByProject(on);
  }

  setOfferLead(on: boolean): void {
    this.offerLead = on;
    this.deps.settings.setOfferLead(on);
  }

  setStagesView(on: boolean): void {
    this.stagesView = on;
    this.deps.settings.setStagesView(on);
  }

  // A workspace's project color, or null from an agent that sends no project. The label is the root shown like the filter's folders, so colors and folders agree.
  projectColorOf(workspace: Workspace): string | null {
    if (!workspace.project) return null;
    const label = projectLabel(this.machines, workspace);
    if (label === null) return null;
    return projectColor({ label, color: workspace.project.color, source: workspace.project.source });
  }

  // The color of a project header or a filter entry: only when the folder stands for one project.
  folderColor(key: string): string | null {
    const workspace = folderProject(this.workspaces, this.machines, key);
    return workspace ? this.projectColorOf(workspace) : null;
  }

  setShowProjectChips(on: boolean): void {
    this.showProjectChips = on;
    if (!on) this.pickedProjects = [];
    this.deps.settings.setShowProjectChips(on);
  }

  // One chip per project the folder filter leaves (picked or not, so every chip stays to tap):
  // none with the switch off or with a single project, where there is nothing to pick between.
  readonly projectChips: ProjectChip[] = $derived.by(() => {
    if (!this.showProjectChips) return [];
    const chips = deriveProjectChips(this.folderVisible, this.machines);
    return chips.length > 1 ? chips : [];
  });

  // The rows the chips hide, by `machineId:id`, computed once per change rather than per row.
  // Only picked projects with a chip on screen count: one that left the list hides nothing, since
  // no chip would be left to turn it off.
  private readonly chipHidden: ReadonlySet<string> = $derived.by(() => {
    const picked = new Set(this.pickedProjects.filter((label) => this.projectChips.some((c) => c.label === label)));
    if (picked.size === 0) return new Set<string>();
    const labelOf = chipLabels(this.workspaces, this.machines);
    return new Set(
      this.workspaces
        .filter((ws) => {
          const label = labelOf(ws);
          return label === null || !picked.has(label);
        })
        .map((ws) => `${ws.machineId}:${ws.id}`),
    );
  });

  togglePickedProject(label: string): void {
    this.pickedProjects = this.pickedProjects.includes(label) ? this.pickedProjects.filter((l) => l !== label) : [...this.pickedProjects, label];
  }

  // A top folder's tap: picks all its projects, or drops them once every one with a chip is picked.
  // Dropping also forgets a pick whose project left the list, or it would narrow the list on its return.
  togglePickedFolder(folder: string): void {
    const inside = (label: string) => label === folder || label.startsWith(`${folder}/`);
    const shown = this.projectChips.map((c) => c.label).filter(inside);
    const others = this.pickedProjects.filter((l) => !inside(l));
    this.pickedProjects = shown.every((l) => this.pickedProjects.includes(l)) ? others : [...others, ...shown];
  }

  clearPickedProjects(): void {
    this.pickedProjects = [];
  }

  isHiddenByChips(workspace: Workspace): boolean {
    return this.chipHidden.has(`${workspace.machineId}:${workspace.id}`);
  }

  setShareLinks(on: boolean): void {
    this.shareLinks = on;
    this.deps.settings.setShareLinks(on);
  }

  setChoosyLinks(on: boolean): void {
    this.choosyLinks = on;
    this.deps.settings.setChoosyLinks(on);
  }

  setLanguageChoice(choice: LanguageChoice): void {
    this.languageChoice = choice;
    this.deps.settings.setLanguageChoice(choice);
    setLanguage(resolveLanguage(choice, phoneLanguages()));
  }

  setTerminalFontSize(size: number): void {
    const clamped = clampFontSize(size);
    this.terminalFontSize = clamped;
    this.deps.settings.setTerminalFontSize(clamped);
  }

  // The key a dictation sends to its provider now: see core/dictation-key-source.ts.
  dictationKey(provider: DictationProvider): string | null {
    return dictationKey(provider, this.active?.machineId ?? null, this.agentDictationKeys);
  }

  // Which keys a machine holds, for its page: never the keys themselves.
  machineHasDictationKey(machineId: string, provider: DictationProvider): boolean {
    return !!this.agentDictationKeys[machineId]?.[provider];
  }

  // Stores (`key`) or removes (`null`) a key on that machine alone; the reply settles
  // `dictationKeySaves`, and an ok one is followed by a fresh getDictationKeys.
  setMachineDictationKey(machineId: string, provider: DictationProvider, key: string | null): void {
    if (this.keyRoute(machineId) !== 'page' || this.statuses[machineId] !== 'online') return;
    this.settleKeySave(machineId, provider, null);
    const cancel = this.startTimer(() => {
      if (this.dictationKeySaves[machineId]?.[provider]?.state === 'pending') {
        this.settleKeySave(machineId, provider, { state: 'failed', error: msg().settings.keySaveNoReply });
      }
    }, KEY_SAVE_REPLY_MS);
    this.keySaveTimers.set(`${machineId}\n${provider}`, cancel);
    const id = String((this.keySaveSeq += 1));
    this.setKeySave(machineId, provider, { state: 'pending', id, removing: key === null });
    this.send(machineId, { type: 'setDictationKey', id, provider, key });
  }

  private settleKeySave(machineId: string, provider: DictationProvider, next: DictationKeySave | null): void {
    const timer = `${machineId}\n${provider}`;
    this.keySaveTimers.get(timer)?.();
    this.keySaveTimers.delete(timer);
    this.setKeySave(machineId, provider, next);
  }

  private setKeySave(machineId: string, provider: DictationProvider, next: DictationKeySave | null): void {
    const { [provider]: _old, ...others } = this.dictationKeySaves[machineId] ?? {};
    this.dictationKeySaves = { ...this.dictationKeySaves, [machineId]: next ? { ...others, [provider]: next } : others };
  }

  // How the attached workspace's machine can be given a key (core/dictation-setup.ts).
  get activeKeyRoute(): KeyRoute {
    return this.active ? this.keyRoute(this.active.machineId) : 'update';
  }

  // How a machine takes a key, from what its connected agent says it answers.
  keyRoute(machineId: string): KeyRoute {
    const features = this.agentFeatures[machineId] ?? [];
    if (features.includes(AGENT_FEATURES.setDictationKey)) return 'page';
    return features.includes(AGENT_FEATURES.dictationKeys) ? 'cli' : 'update';
  }

  // The machines whose operator provides this key, for Settings to name.
  dictationKeySources(provider: DictationProvider): string[] {
    return dictationKeySources(provider, this.machines, this.agentDictationKeys);
  }

  // A machine switched off or removed (here or in another page context) is closed without an
  // `offline` status, so its keys are dropped here too.
  private pruneDictationKeys(): void {
    const kept = new Set(this.machines.filter(isConnectable).map((m) => m.id));
    for (const id of Object.keys(this.agentDictationKeys)) if (!kept.has(id)) this.dropDictationKeys(id);
  }

  private dropDictationKeys(machineId: string): void {
    if (!(machineId in this.agentDictationKeys)) return;
    const { [machineId]: _dropped, ...rest } = this.agentDictationKeys;
    this.agentDictationKeys = rest;
  }

  get presetKeys(): PresetKeys {
    // With no workspace open (Settings), what a workspace would get on some machine.
    if (!this.active) {
      const somewhere = (provider: DictationProvider) => Object.values(this.agentDictationKeys).some((keys) => !!keys[provider]);
      return {
        elevenlabs: somewhere('elevenlabs'),
        openrouter: somewhere('openrouter'),
        claude: Object.values(this.claudeVoiceOn).some(Boolean) ? 'ok' : 'unavailable',
      };
    }
    const keys = { elevenlabs: !!this.dictationKey('elevenlabs'), openrouter: !!this.dictationKey('openrouter') };
    const { machineId, command, asking } = this.active;
    const claude = !this.claudeVoiceOn[machineId] ? 'unavailable' : !runsClaude(command) ? 'not-claude' : asking ? 'asking' : 'ok';
    return { ...keys, claude };
  }

  get currentPreset(): DictationPreset {
    return currentPreset(this.dictationPresets, this.currentPresetId, this.presetKeys);
  }

  selectPreset(id: string): void {
    this.currentPresetId = id;
    this.deps.settings.setCurrentPresetId(id);
  }

  saveDictationPresets(presets: DictationPreset[]): void {
    this.dictationPresets = presets;
    this.deps.settings.setDictationPresets(presets);
  }

  addDictationPreset(): void {
    this.back();
    this.addingPreset = true;
    this.view = 'settings';
  }

  // Opens the attached workspace's machine page at that key's field.
  openDictationKeySettings(provider: DictationProvider): void {
    const machineId = this.active?.machineId;
    this.back();
    this.dictationKeyFocus = machineId ? { machineId, provider } : null;
    this.view = 'settings';
  }

  resetDictationPresets(): void {
    this.dictationPresets = [...DEFAULT_PRESETS];
    this.deps.settings.setDictationPresets(null);
  }

  setFolderFilter(keys: string[]): void {
    this.folderFilter = keys;
    this.deps.settings.setFolderFilter(keys);
  }

  setFolderHidden(keys: string[]): void {
    this.folderHidden = keys;
    this.deps.settings.setFolderHidden(keys);
  }

  setFolderFilterMode(mode: FilterMode): void {
    this.folderFilterMode = mode;
    this.deps.settings.setFolderFilterMode(mode);
  }

  toggleParked(): void {
    this.parkedExpanded = !this.parkedExpanded;
  }

  toggleEnded(): void {
    this.endedExpanded = !this.endedExpanded;
  }

  // The agent brings it back parked; opening it then resumes the conversation.
  resumeEnded(machineId: string, id: string): void {
    this.pendingResume = { machineId, id };
    this.send(machineId, { type: 'resumeEnded', workspaceId: id });
  }

  private requestEnded(machineId: string): void {
    if ((this.agentFeatures[machineId] ?? []).includes(AGENT_FEATURES.endedWorkspaces)) this.send(machineId, { type: 'listEnded' });
  }

  private maybeOpenResumed(): void {
    const pending = this.pendingResume;
    if (!pending) return;
    const back = this.workspaces.find((w) => w.machineId === pending.machineId && w.id === pending.id);
    if (!back) return;
    this.pendingResume = null;
    if (this.view === 'list') this.open(back);
  }

  toggleChildren(key: string): void {
    if (!this.expandedParents.delete(key)) this.expandedParents.add(key);
  }

  toggleStage(name: string): void {
    if (!this.collapsedStages.delete(name)) this.collapsedStages.add(name);
  }

  setKeyboardAnchor(focus: (() => void) | null): void {
    this.keyboardAnchor = focus;
  }

  notifyUpdateAvailable(label: string | null): void {
    this.incomingBuildLabel = label;
    this.updateReady = true;
  }

  applyUpdate(): void {
    this.deps.applyUpdate?.();
  }

  requestCreate(machineId: string, projectPath: string, command: string, remember = false, box = false, lead = false): void {
    // Open the keyboard while the create tap's gesture is still live (see keyboardAnchor).
    this.keyboardAnchor?.();
    this.createError = null;
    // Only this machine's ids: short ids (`<folder>-<n>`) repeat across machines.
    const existingIds = new Set(this.workspaces.filter((w) => w.machineId === machineId).map((w) => w.id));
    this.pendingCreate = { machineId, projectPath, existingIds };
    this.lastMachineId = machineId;
    this.deps.settings.setLastMachine(machineId);
    this.lastCommand = command;
    this.deps.settings.setLastCommand(command);
    this.send(machineId, { type: 'create', projectPath, command, ...(remember ? { remember } : {}), ...(box ? { box } : {}), ...(lead ? { lead } : {}) });
    // Stay on the create form until the agent confirms the workspace (then we jump into it)
    // or reports an error (surfaced inline). This keeps the form's draft so the user can fix
    // a bad path without retyping.
  }

  // A create the agent has not answered yet (a boxed one takes seconds): the form's Create waits,
  // unless the machine dropped, which may have taken the answer with it.
  get creating(): boolean {
    const pending = this.pendingCreate;
    return pending !== null && this.statuses[pending.machineId] === 'online';
  }

  // Once the agent reports the new workspace, jump into it with the keyboard up so the
  // user can type the first command. Matching by (machine, path, not-seen-before id)
  // pinpoints the one we just created even if others share the path.
  private maybeOpenCreated(): void {
    const pending = this.pendingCreate;
    if (!pending) return;
    // The agent stores the path resolved; the form sends it as typed.
    const asked = normalizeProjectPath(pending.projectPath);
    const created = this.workspaces.find(
      (w) => w.machineId === pending.machineId && normalizeProjectPath(w.projectPath) === asked && !pending.existingIds.has(w.id),
    );
    if (!created) return;
    this.pendingCreate = null;
    if (this.view === 'list' || this.view === 'create') this.open(created, true);
  }

  private origin(): string {
    return this.deps.origin ?? location.origin;
  }

  // A pairing code or link, scanned or pasted: adds (or updates) the machine's entry and connects
  // it. Returns the machine's name, why it was refused, or that the owner declined.
  pairFromLink(text: string): { name: string } | { error: string } | { declined: true } {
    const read = readPairingLink(text, this.origin());
    if (!read.ok) return { error: read.reason };
    // A code pasted from a chat is as foreign as a link opened from one, so the owner is asked
    // the same question, naming every host and the key `tarfa pair` printed. A refusal is shown
    // beside the input rather than in a dialog.
    let error = '';
    const machine = acceptPairingLink(this.deps.settings.list(), read.link, {
      confirm: this.deps.confirm,
      alert: (message) => (error = message),
      newId: this.deps.newId,
    });
    if (!machine) return error ? { error } : { declined: true };
    this.applyPairing(machine);
    return { name: read.link.name };
  }

  // A pairing link tapped inside the app (a terminal link, any in-app link): handled here, by the
  // running app, rather than opened in another page context that would add the entry behind its
  // back. False when `uri` is not a pairing link, which is then the browser's to open.
  openPairingLink(uri: string): boolean {
    if (!parsePairingLink(uri)) return false;
    const read = readPairingLink(uri, this.origin());
    if (!read.ok) {
      this.deps.alert(read.reason);
      return true;
    }
    const machine = acceptPairingLink(this.deps.settings.list(), read.link, this.deps);
    if (machine) this.applyPairing(machine);
    return true;
  }

  // A workspace link tapped or pasted in the app. A full URL is taken only from this app's own
  // origin; false hands anything else to the browser.
  openWorkspaceLink(uri: string): boolean {
    const link = parseWorkspaceLink(uri);
    if (!link) return false;
    const trimmed = uri.trim();
    if (!trimmed.startsWith('#')) {
      try {
        if (new URL(trimmed).origin !== this.origin()) return false;
      } catch {
        return false;
      }
    }
    this.requestWorkspaceOpen(link);
    return true;
  }

  // Waits for the machine's list, since the link usually wakes the app before it reconnects.
  // Navigation only: it never switches a machine on or pairs, and it gives way to anything the
  // user opens meanwhile.
  requestWorkspaceOpen(link: WorkspaceLink): void {
    // A link the app was launched with arrives before the machines are read.
    if (!this.started) {
      this.launchLink = link;
      return;
    }
    this.linkOpen?.cancel();
    const cancel = this.startTimer(() => {
      if (this.linkOpen?.cancel !== cancel) return;
      const machine = linkedMachine(this.machines, link);
      const stayed = this.stillWhereLinkFound();
      this.linkOpen = null;
      if (machine && stayed) this.actionError = msg().app.workspaceLink.unreachable(machine.name);
    }, RECONNECT_GRACE_MS);
    this.linkOpen = { link, view: this.view, activeKey: this.activeKey(), freshList: false, cancel };
    const machine = linkedMachine(this.machines, link);
    if (machine && this.statuses[machine.id] === 'online') {
      this.deps.manager.checkLiveness(machine.id);
      this.send(machine.id, { type: 'list' });
    }
    this.settleLinkOpen();
  }

  holdWorkspaceLink(link: string): void {
    this.heldWorkspaceLink = link;
  }

  openHeldLinkHere(): void {
    const held = this.heldWorkspaceLink;
    this.heldWorkspaceLink = null;
    const link = held === null ? null : parseWorkspaceLink(held);
    if (link) this.requestWorkspaceOpen(link);
  }

  private activeKey(): string | null {
    return this.active ? `${this.active.machineId}\n${this.active.id}` : null;
  }

  private stillWhereLinkFound(): boolean {
    return this.linkOpen === null || (this.view === this.linkOpen.view && this.activeKey() === this.linkOpen.activeKey);
  }

  private settleLinkOpen(): void {
    const pending = this.linkOpen;
    if (!pending) return;
    const drop = () => {
      pending.cancel();
      this.linkOpen = null;
    };
    if (!this.stillWhereLinkFound()) return drop();
    const outcome = resolveLinkOpen(pending.link, { machines: this.machines, workspaces: this.workspaces, freshList: pending.freshList });
    if (outcome.kind === 'wait') return;
    drop();
    if (outcome.kind === 'open') return this.open(outcome.workspace);
    const notice = msg().app.workspaceLink;
    if (outcome.reason === 'notPaired') this.actionError = notice.notPaired;
    else if (outcome.reason === 'switchedOff') this.actionError = notice.switchedOff(outcome.machine.name);
    else this.actionError = notice.gone(pending.link.workspaceId, outcome.machine.name);
  }

  holdForInstall(link: string): void {
    const parsed = parsePairingLink(link);
    if (parsed) this.installFirst = { name: parsed.name, link };
  }

  pairInBrowser(): void {
    const held = this.installFirst;
    this.installFirst = null;
    if (held) this.openPairingLink(held.link);
  }

  // The entry a pairing link made, applied as `pairingPlan` says. A probed link that connects
  // is kept, without its secret (spent, or needless), and only when it changes the entry, since
  // applying an entry reconnects it.
  applyPairing(machine: MachineConfig): void {
    this.view = 'list';
    const plan = pairingPlan(this.deps.settings.list(), machine);
    if (plan === 'add') return this.addMachine(machine);
    void this.deps.manager.probe(machine).then((connected) => {
      const proven = { ...machine, pairing: undefined };
      const current = this.deps.settings.list().find((m) => m.id === machine.id);
      // An entry with no `enabled` is on, as the link's copy says outright.
      const changed = JSON.stringify(current && { ...current, enabled: current.enabled !== false }) !== JSON.stringify(proven);
      if (connected && changed) this.addMachine(proven);
      else if (!connected && plan === 'probe') this.deps.alert(msg().pairing.linkUnreachable(machine.name));
    });
  }

  // Machine entries written by another page context of the app (a pairing link opened in a new
  // window): taken up when they differ, since applying them reconnects every machine.
  refreshMachines(): void {
    const stored = this.deps.settings.list();
    if (JSON.stringify(stored) === JSON.stringify(this.machines)) return;
    const byId = (list: MachineConfig[]) => JSON.stringify([...list].sort((a, b) => (a.id < b.id ? -1 : 1)));
    if (byId(stored) === byId(this.machines)) {
      // Only reordered: the connections are keyed by id, so none needs rebuilding.
      this.machines = stored;
      return;
    }
    this.machines = stored;
    this.deps.manager.setMachines(this.machines);
    this.pruneDictationKeys();
    this.recomputeGrace();
  }

  addMachine(config: MachineConfig): void {
    this.deps.settings.add(config);
    this.machines = this.deps.settings.list();
    this.deps.manager.setMachines(this.machines);
    this.pruneDictationKeys();
    this.recomputeGrace();
  }

  updateMachine(id: string, patch: { addresses: string[]; defaultPath?: string; agentKey?: string }): void {
    this.deps.settings.update(id, patch);
    this.machines = this.deps.settings.list();
    this.deps.manager.setMachines(this.machines);
    this.pruneDictationKeys();
    this.recomputeGrace();
  }

  removeMachine(id: string): void {
    this.deps.settings.remove(id);
    this.machines = this.deps.settings.list();
    this.deps.manager.setMachines(this.machines);
    this.pruneDictationKeys();
    this.recomputeGrace();
  }

  // Order only: the connections are keyed by id, so none is rebuilt.
  moveMachine(id: string, to: number): void {
    this.deps.settings.move(id, to);
    this.machines = this.deps.settings.list();
  }

  toggleMachine(id: string): void {
    const current = this.machines.find((m) => m.id === id);
    if (!current) return;
    this.deps.settings.setEnabled(id, current.enabled === false);
    this.machines = this.deps.settings.list();
    this.deps.manager.setMachines(this.machines);
    this.pruneDictationKeys();
    this.recomputeGrace();
  }

  private failDeviceKey(err: unknown): void {
    this.deviceKeyError = describeError(err);
    this.deviceKeyUnreadable = err instanceof UnreadableDeviceKeyError;
  }

  async replaceDeviceKey(): Promise<void> {
    if (!this.deviceKeyUnreadable || !this.deps.replaceDeviceKey) return;
    try {
      this.deviceKey = await this.deps.replaceDeviceKey();
      this.deviceKeyError = null;
      this.deviceKeyUnreadable = false;
    } catch (err) {
      this.failDeviceKey(err);
      return;
    }
    for (const m of this.machines) {
      if (isConnectable(m)) this.reconnectMachine(m.id);
    }
  }

  reconnectMachine(id: string): void {
    this.deps.connectionLog?.push(id, 'manual-reconnect');
    this.deps.manager.reconnect(id);
  }

  private send(machineId: string, message: ClientMessage): void {
    this.deps.manager.send(machineId, message);
  }
}

// An agent refusal the phone has its own wording for; any other error shows the agent's text.
function agentErrorText(error: { code: string; message: string }): string {
  const worded = msg().errors.agent;
  return Object.hasOwn(worded, error.code) ? worded[error.code as keyof typeof worded] : error.message;
}
