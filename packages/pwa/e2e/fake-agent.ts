import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { AGENT_FEATURES, audioMediaType, imageMediaType, pdfMediaType, type EndedWorkspace, type ProjectStage } from '@tarfa/contracts';
import { REFUSAL, generateAgentKeys, generatePairingSecret } from '@tarfa/secure-channel';
import { FEATURES, NoiseClientConnection, type NoiseClientConnectionOptions } from '@tarfa/cli/src/server/noise-client-connection.ts';
import { startDeviceGate } from '@tarfa/cli/src/server/device-gate-wiring.ts';
import { startPhoneListener } from '@tarfa/cli/src/infrastructure/phone-listener.ts';
import { PhoneAdmission } from '@tarfa/cli/src/application/phone-admission.ts';
import { DiskReadLimiter } from '@tarfa/cli/src/application/disk-read-limiter.ts';
import { FileDeviceStore } from '@tarfa/cli/src/infrastructure/file-device-store.ts';
import { FilePairingStore } from '@tarfa/cli/src/infrastructure/file-pairing-store.ts';
import { addPairing } from '@tarfa/cli/src/application/pairing.ts';
import { revokeDevice } from '@tarfa/cli/src/application/device-roster.ts';
import type { FrameSocket } from '@tarfa/cli/src/ports/frame-socket.ts';

// A 1×1 transparent PNG, served as an in-session media read.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

// A minimal PDF byte blob served for .pdf paths. The e2e only asserts the PWA reads it and
// mounts an iframe with a blob URL — it needn't be a fully renderable PDF.
const TINY_PDF = Buffer.from('%PDF-1.4\n%%EOF\n', 'utf8');

// A minimal audio byte blob served for audio paths. The e2e only asserts the PWA reads it and
// mounts an <audio> with a blob URL — it needn't be a playable clip.
const TINY_AUDIO = Buffer.from('ID3\x03\x00\x00\x00', 'binary');

// An 8×8 solid-color JPEG served as the browser stream's canned frame. The frame's
// metadata (not the JPEG's own size) drives the PWA's coordinate mapping, so it carries
// a realistic 1280×720 device size.
const TINY_JPEG_B64 =
  '/9j/4AAQSkZJRgABAQAAAAAAAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAB//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/ALQBCZX/2Q==';
const BROWSER_FRAME_METADATA = { deviceWidth: 1280, deviceHeight: 720 };

// The canned bytes a media path is served as,
// typed as the real agent types it (from the extension).
function mediaFor(path: string): { type: string; bytes: Buffer } | null {
  if (imageMediaType(path)) return { type: imageMediaType(path), bytes: TINY_PNG };
  if (pdfMediaType(path)) return { type: pdfMediaType(path), bytes: TINY_PDF };
  if (audioMediaType(path)) return { type: audioMediaType(path), bytes: TINY_AUDIO };
  return null;
}

// One client connection inside its Noise session, as the message switch sees it.
interface Conn {
  // What the transport proved (the real `ClientConnection.keyCredential`): an enrolled device key,
  // or a pairing code spent just now. Nothing else authenticates.
  readonly keyCredential?: 'device' | 'pairing';
  send: (message: unknown) => void;
  refuse: (reason: string) => void;
  close: () => void;
  onMessage: (listener: (message: Record<string, unknown>) => void) => void;
  onClose: (listener: () => void) => void;
  // The real `ClientConnection.onKeyAuthenticated`: an enrolled key whose hello asked to be served at once.
  onKeyAuthenticated: (listener: () => void) => void;
}

// The real agent's session: the IK handshake, the device gate over the roster and pairing files,
// enrolment at `authResult`, refusals in band. Only the message switch below is fake.
function noiseConn(conn: NoiseClientConnection): Conn {
  return {
    get keyCredential() {
      return conn.keyCredential;
    },
    send: (m) => conn.send(m as never),
    refuse: (reason) => conn.refuse(reason),
    close: () => conn.close(),
    onMessage: (l) => conn.onMessage((raw) => l(raw as Record<string, unknown>)),
    onClose: (l) => conn.onClose(l),
    onKeyAuthenticated: (l) => conn.onKeyAuthenticated(l),
  };
}

export interface FakeAgent {
  // The agent's phone listener, and the address a machine entry for it holds.
  port: number;
  url: string;
  // Records each `create` the agent received, so a spec can assert the command that was sent.
  created: Array<{ projectPath: string; command: string; box?: true }>;
  // Every message received on the terminal socket, so specs can assert fire-and-forget
  // client messages that the agent answers with nothing.
  received: Array<Record<string, unknown>>;
  sendOutput: (workspaceId: string, data: string) => void;
  // A program in the workspace asked for a browser: faithful to the real agent, the page waits
  // per workspace (latest wins), goes to the device viewing it now and on each attach, until that
  // device answers openUrlDone with its id.
  openUrl: (workspaceId: string, id: string, url: string) => void;
  // Every message received on a browser stream, so specs can assert input/navigate.
  browserReceived: Array<{ session: string; message: Record<string, unknown> }>;
  // The live browser-session set the fake reports (mutable): `list` replies with it.
  browserSessions: Array<{ name: string }>;
  // Closes every open browser stream (`browserClosed`), simulating a transient drop.
  closeBrowserSockets: () => void;
  // The agent's X25519 public key a machine entry pins.
  agentKey: string;
  // Connection-log batches received inside the session.
  clientLogs: unknown[];
  // What a media path is served as instead of its canned bytes, keyed by file name (mutable): lets
  // a spec play a hostile agent that answers a `.pdf` with another media type.
  mediaOverrides: Map<string, { type: string; bytes: Buffer }>;
  // Phone sockets the agent took into a session, refused ones included.
  upgrades: number;
  // Mints a pairing code, as `tarfa pair` does: live, or already expired or spent.
  newPairing: (state?: 'live' | 'expired' | 'used') => Promise<string>;
  // Revokes every enrolled device, as `tarfa devices revoke` does from another process: resolves
  // once the agent has noticed and closed their sessions.
  revokeAll: () => Promise<void>;
  // Holds every `workspaces` reply to `list` until the returned release is called, so a spec
  // can watch the home screen of a machine that is online but has not listed yet.
  holdList: () => () => void;
  // Whether the `workspaces` reply says Claude voice works on this machine (mutable; false, as
  // on a Mac or with no loopback, until a spec sets it).
  claudeVoice: boolean;
  // Claude's last reply per workspace id, as the agent keeps it from the Stop hook (mutable).
  lastReplies: Record<string, string>;
  // The TARFA_PHONE_ADDRESSES an accepted session names (mutable; none until a spec sets them).
  phoneAddresses: string[] | undefined;
  // The keys `tarfa dictation-key` stored on this machine, sent on getDictationKeys and changed by
  // setDictationKey (mutable).
  dictationKeys: { elevenlabs?: string; openrouter?: string };
  // Whether its authResult names setDictationKey (mutable, for sessions opened after; true).
  // False plays an agent from before phones could store a key.
  takesKeys: boolean;
  // The project's stage list (mutable, for sessions opened after; none until a spec sets it). Set,
  // the authResult names `stages`, every listed workspace carries the list, and `setStage` is
  // honoured; unset plays an agent from before stages.
  stages: ProjectStage[] | undefined;
  // Whether its authResult names `boxes` (mutable, for sessions opened after; false). A `create`
  // with `box` then makes a boxed workspace, as the real agent does.
  boxes: boolean;
  // Whether its authResult names `voiceCall` (mutable, for sessions opened after; false). A call is
  // then picked up at once, or refused with `callError`.
  voiceCall: boolean;
  callError: string | null;
  // A box asks for a grant, as the real agent's BoxGrantRequests does: every phone is sent the
  // waiting set now and after each `list`, and a decideGrant takes it out, answered grantDecided.
  askGrant: (request: { id: string; workspaceId: string; role: string; grant: string; label: string; minutes: number; reason: string; askedAt: string }) => void;
  // Each decideGrant received, in order.
  grantDecisions: Array<{ id: string; approve: boolean }>;
  // Commands the boxes ran under a grant, served in grantHistory after the requests.
  grantRuns: Array<{ workspaceId: string; at: string; grant: string; command: string[]; stdin?: string; code?: number }>;
  // The recently ended workspaces `listEnded` answers with (mutable; none). A resumeEnded of a
  // resumable one takes it out and lists it back parked, as the real agent does.
  ended: EndedWorkspace[];
  // The scratch directory holding its roster and pairing files, removed by close().
  home: string;
  close: () => Promise<void>;
}

type FakeWorkspace = {
  machineId: string;
  id: string;
  name: string;
  projectPath: string;
  command: string;
  createdAt: number;
  lastActivityAt: number;
  status: string;
  box?: string;
  urgent?: boolean;
  lead?: true;
  github?: { owner: string; repo: string; ownerType?: 'user' | 'org' };
  parentId?: string;
  waitingOn?: 'parent';
  stage?: { name: string; kind: ProjectStage['kind']; since: number };
  waiting?: true;
  turnEnded?: true;
  project?: { root: string; color?: string; source?: 'project' | 'company' };
};

// The default two-workspace set most specs rely on. Pass `workspacesOverride` to exercise a
// different shape (e.g. a long-named session for the list-overflow guard) without disturbing it.
export const DEFAULT_WORKSPACES: FakeWorkspace[] = [
  { machineId: 'agent-machine-id', id: 'perch-demo', name: 'demo', projectPath: '/home/u/workspace/demo', command: 'bash', createdAt: 1, lastActivityAt: 1, status: 'needs-feedback', github: { owner: 'Acme-Org', repo: 'acme-app', ownerType: 'org' } },
  { machineId: 'agent-machine-id', id: 'perch-other', name: 'other', projectPath: '/home/u/workspace/other', command: 'bash', createdAt: 2, lastActivityAt: 2, status: 'needs-feedback' },
];

// A machine entry for this fake, as a pairing link stores it: with a live pairing code, which the
// first connect spends to enrol the page's device key (pass `pairing: undefined` for none).
// `seedMachine` writes it before the page loads.
export async function machineEntry(agent: FakeAgent, overrides: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const pairing = 'pairing' in overrides ? {} : { pairing: await agent.newPairing() };
  return { id: 'test', name: 'Test', addresses: [agent.url], agentKey: agent.agentKey, ...pairing, ...overrides };
}

export async function seedMachine(page: Page, agent: FakeAgent, overrides: Record<string, unknown> = {}): Promise<void> {
  await page.addInitScript((m) => localStorage.setItem('tarfa.machines', JSON.stringify([m])), await machineEntry(agent, overrides));
}

// The gate's stores, with every call kept until it settles. A session already closed still finishes
// what it began: a spent pairing code goes on to write the enrolment, so one call leads to the next.
function trackedStores(home: string) {
  const pending = new Set<Promise<unknown>>();
  const track = <T>(call: Promise<T>): Promise<T> => {
    const settled = () => pending.delete(call);
    pending.add(call);
    call.then(settled, settled);
    return call;
  };
  const store = new (class extends FileDeviceStore {
    override read() {
      return track(super.read());
    }
    override update(...args: Parameters<FileDeviceStore['update']>) {
      return track(super.update(...args));
    }
  })(join(home, 'devices.json'));
  const pairings = new (class extends FilePairingStore {
    override read() {
      return track(super.read());
    }
    override update(...args: Parameters<FilePairingStore['update']>) {
      return track(super.update(...args));
    }
  })(join(home, 'pairing.json'));
  const idle = async () => {
    while (pending.size > 0) {
      await Promise.allSettled(pending);
      // Past the microtasks a settled call's caller continues in, where it makes the next one.
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return { store, pairings, idle };
}

// A fake agent behind the real agent's phone path: its phone listener (upgrades on any path, the
// admission bounds) and its device gate over roster and pairing files in a scratch directory,
// each socket served by the agent's own NoiseClientConnection, so every spec runs the IK handshake, the
// device hello and enrolment in WebKit. Only the messages inside the session are canned. A seeded
// entry enrols its fresh device key with its pairing code on first connect.
export async function startFakeAgent(
  workspacesOverride?: FakeWorkspace[],
  browserSessionsOverride?: Array<{ name: string }>,
): Promise<FakeAgent> {
  const keys = generateAgentKeys();
  await mkdir('.tmp', { recursive: true });
  const home = await mkdtemp(join('.tmp', 'fake-agent-'));
  const { store, pairings, idle } = trackedStores(home);
  let upgrades = 0;
  let claudeVoice = false;
  let phoneAddresses: string[] | undefined;
  const lastReplies: Record<string, string> = {};
  const dictationKeys: { elevenlabs?: string; openrouter?: string } = {};
  let takesKeys = true;
  let stages: ProjectStage[] | undefined;
  let boxes = false;
  let voiceCall = false;
  let callError: string | null = null;
  const ended: EndedWorkspace[] = [];
  const sessions = new Set<NoiseClientConnection>();
  {
    const browserReceived: Array<{ session: string; message: Record<string, unknown> }> = [];
    // Each connection's open browser streams: stream id → session name.
    const openStreams = new Map<Conn, Map<string, string>>();
    // Faithful to the real agent's single-viewer registry (keyed by session name): a new authed
    // viewer of the same session evicts the prior one with ended{opened-elsewhere}.
    const browserHolders = new Map<string, { conn: Conn; stream: string }>();
    // Faithful to the real agent's ViewerRegistry: one viewer per workspace. A new attach
    // evicts the prior holder with `detached: opened-elsewhere`, which is what drives the
    // "Opened on another device" overlay in the PWA.
    const holders = new Map<string, Conn>();
    const openRequests = new Map<string, { id: string; url: string }>();
    const conns = new Set<Conn>();
    const clientLogs: unknown[] = [];
    const mediaOverrides = new Map<string, { type: string; bytes: Buffer }>();
    // Shared workspace state so a setStatus flips the status and the change is broadcast to
    // every connection — faithful to the real agent's synced, last-writer-wins status store.
    const workspaces = workspacesOverride ?? DEFAULT_WORKSPACES.map((w) => ({ ...w }));
    const created: Array<{ projectPath: string; command: string; box?: true }> = [];
    const received: Array<Record<string, unknown>> = [];
    // Mirrors a machine with `claude` installed (not `codex`) that has launched `pi` before.
    let customLaunchers = ['pi'];
    // One live agent-browser session named after the demo workspace (attached by the
    // name === workspace.id rule) when that workspace exists.
    let heldLists: Array<() => void> | null = null;
    const browserSessions: Array<{ name: string }> =
      browserSessionsOverride ??
      (workspaces.some((w) => w.id === 'perch-demo') ? [{ name: 'perch-demo' }] : []);
    const wire = (ws: FakeWorkspace) => (stages ? { ...ws, stages } : ws);
    const grantRequests: Array<Parameters<FakeAgent['askGrant']>[0]> = [];
    const grantDecisions: FakeAgent['grantDecisions'] = [];
    const grantRuns: FakeAgent['grantRuns'] = [];
    // Every request ever asked, with what became of it: the history the real agent keeps on disk.
    const grantOutcomes = new Map<string, { request: Parameters<FakeAgent['askGrant']>[0]; outcome: 'waiting' | 'approved' | 'denied'; decidedAt?: string; until?: string }>();
    const broadcastGrants = () => {
      for (const client of conns) client.send({ type: 'grantRequests', requests: grantRequests });
    };
    const broadcast = (ws: FakeWorkspace) => {
      for (const client of conns) client.send({ type: 'workspaceUpdated', workspace: wire(ws) });
    };
    const serve = (conn: Conn) => {
      conns.add(conn);
      let attached = '';
      const streams = new Map<string, string>();
      // Streams whose opening `auth` has been answered.
      const authedStreams = new Set<string>();
      openStreams.set(conn, streams);
      const releaseHolder = (stream: string) => {
        const session = streams.get(stream);
        const holder = session === undefined ? undefined : browserHolders.get(session);
        if (holder && holder.conn === conn && holder.stream === stream) browserHolders.delete(session!);
      };
      conn.onClose(() => {
        conns.delete(conn);
        openStreams.delete(conn);
        for (const stream of streams.keys()) releaseHolder(stream);
        if (attached && holders.get(attached) === conn) holders.delete(attached);
      });
      // Faithful to the real handler: once served at once, the phone's own auth is answered already.
      let authed = false;
      const route = (msg: Record<string, unknown>) => {
        const send = conn.send;
        switch (msg.type) {
          case 'auth': {
            // Faithful to the real agent's handler: auth returns ONLY authResult (with the side
            // channels it serves). Workspaces are sent in response to an explicit `list` — so the
            // E2E exercises the client actually requesting the list on connect. The session adds
            // `enrolled` once the roster is written, and the PWA then forgets the pairing code.
            const byKey = conn.keyCredential;
            if (authed) {
              break;
            } else if (byKey) {
              authed = true;
              send({ type: 'authResult', ok: true, credential: byKey });
            } else {
              send({ type: 'authResult', ok: false });
              conn.close();
            }
            break;
          }
          case 'readMedia': {
            // Faithful to the real agent's chunked read; the canned files fit in one chunk.
            const id = String(msg.id);
            const media = mediaOverrides.get(String(msg.path).split('/').pop() ?? '') ?? mediaFor(String(msg.path));
            if (!media) {
              send({ type: 'media', id, result: 'not-found' });
              break;
            }
            send({ type: 'media', id, result: 'ok', mediaType: media.type, size: media.bytes.byteLength });
            send({ type: 'mediaChunk', id, seq: 0, data: media.bytes.toString('base64') });
            break;
          }
          case 'browserOpen':
            streams.set(String(msg.stream), String(msg.session));
            break;
          case 'browserClose':
            releaseHolder(String(msg.stream));
            streams.delete(String(msg.stream));
            break;
          case 'browser': {
            // The browser protocol inside the stream. Faithful to the real agent, its opening
            // `auth` is admitted whatever its token (the session is already authenticated, and
            // a paired phone holds none); anything else first closes it. `authResult` then
            // piping — one `url` and one canned `frame` stand in for it.
            const stream = String(msg.stream);
            const session = streams.get(stream);
            if (session === undefined) break;
            const inner = JSON.parse(String(msg.data)) as Record<string, unknown>;
            browserReceived.push({ session, message: inner });
            const sendBrowser = (m: unknown) => send({ type: 'browser', stream, data: JSON.stringify(m) });
            if (inner.type !== 'auth' && !authedStreams.has(stream)) {
              streams.delete(stream);
              send({ type: 'browserClosed', stream });
              break;
            }
            if (inner.type === 'auth') {
              authedStreams.add(stream);
              const prior = browserHolders.get(session);
              if (prior && (prior.conn !== conn || prior.stream !== stream)) {
                prior.conn.send({ type: 'browser', stream: prior.stream, data: JSON.stringify({ type: 'ended', reason: 'opened-elsewhere' }) });
                prior.conn.send({ type: 'browserClosed', stream: prior.stream });
                openStreams.get(prior.conn)?.delete(prior.stream);
              }
              browserHolders.set(session, { conn, stream });
              sendBrowser({ type: 'authResult', ok: true });
              sendBrowser({ type: 'url', url: 'https://example.com/' });
              sendBrowser({ type: 'frame', data: TINY_JPEG_B64, metadata: BROWSER_FRAME_METADATA });
            } else if (inner.type === 'ping') {
              sendBrowser({ type: 'pong' });
            }
            break;
          }
          case 'clientLog':
            clientLogs.push(msg.batch);
            send({ type: 'clientLogAck', id: String(msg.id), ok: true });
            break;
          case 'list':
            // machineId here is the AGENT's TARFA_MACHINE_ID, deliberately DIFFERENT from the
            // PWA's machine config id (seeded as 'test' in the E2E). The client must route
            // attach/input by the connection id, not this value — so the E2E covers that.
            if (heldLists) heldLists.push(() => send({ type: 'workspaces', workspaces: workspaces.map(wire), claudeVoice }));
            else send({ type: 'workspaces', workspaces: workspaces.map(wire), claudeVoice });
            // Faithful to the real agent: browserSessions follows every workspaces reply;
            // sending the (possibly empty) list also marks the agent as browser-capable.
            send({ type: 'browserSessions', sessions: browserSessions });
            if (grantRequests.length > 0) send({ type: 'grantRequests', requests: grantRequests });
            // Faithful to a Linux agent: load readings arrive unprompted on a timer. One
            // right after the list is enough for the E2E, and mirrors the first real tick.
            send({
              type: 'stats',
              stats: {
                cpuPercent: 12,
                memory: { usedBytes: 17_179_869_184, totalBytes: 31_138_512_896 },
                swapUsedBytes: 9_771_384_832,
                limit: {
                  usedBytes: 16_451_035_136,
                  totalBytes: 18_253_611_008,
                  stallPercent: 0,
                  maxBytes: 21_474_836_480,
                  reclaimableBytes: 4_617_089_024,
                  oomKills: 7,
                },
              },
            });
            break;
          case 'setStatus': {
            const ws = workspaces.find((w) => w.id === String(msg.workspaceId));
            if (ws) {
              ws.status = String(msg.status);
              // As the real agent: the Waiting pick holds the turn as over, any other pick ends that.
              if (msg.status === 'working' && msg.waiting === true) ws.turnEnded = true;
              else delete ws.turnEnded;
              broadcast(ws);
            }
            break;
          }
          case 'decideGrant': {
            const id = String(msg.id);
            const approve = msg.approve === true;
            grantDecisions.push({ id, approve });
            const at = grantRequests.findIndex((r) => r.id === id);
            if (at < 0) {
              send({ type: 'grantDecided', id, approved: approve, ok: false, error: 'that request is no longer waiting' });
              break;
            }
            grantRequests.splice(at, 1);
            const known = grantOutcomes.get(id)!;
            Object.assign(known, approve ? { outcome: 'approved', decidedAt: '2026-12-25T10:01:00.000Z', until: '2026-12-25T10:31:00.000Z' } : { outcome: 'denied', decidedAt: '2026-12-25T10:01:00.000Z' });
            broadcastGrants();
            send({ type: 'grantDecided', id, approved: approve, ok: true });
            break;
          }
          case 'grantHistory': {
            const workspaceId = String(msg.workspaceId);
            const requests = [...grantOutcomes.values()].filter((o) => o.request.workspaceId === workspaceId).map(({ request, ...rest }) => ({ kind: 'request', ...request, ...rest }));
            const runs = grantRuns.filter((r) => r.workspaceId === workspaceId).map(({ workspaceId: _w, ...run }) => ({ kind: 'run', ...run }));
            send({ type: 'grantHistory', workspaceId, entries: [...requests, ...runs] });
            break;
          }
          case 'setStage': {
            // Faithful to the real agent: a name from the list (case-insensitive, stored with the
            // list's spelling); the status stays.
            const ws = workspaces.find((w) => w.id === String(msg.workspaceId));
            const stage = stages?.find((s) => s.name.toLowerCase() === String(msg.stage).toLowerCase());
            if (ws && stage) {
              ws.stage = { name: stage.name, kind: stage.kind, since: Date.now() };
              broadcast(ws);
            }
            break;
          }
          case 'setLead': {
            // One lead per machine: taking the role broadcasts the one that lost it too.
            for (const ws of workspaces) {
              const lead = msg.lead === true && ws.id === String(msg.workspaceId);
              if (!!ws.lead === lead || (msg.lead !== true && ws.id !== String(msg.workspaceId))) continue;
              if (lead) ws.lead = true;
              else delete ws.lead;
              broadcast(ws);
            }
            break;
          }
          case 'setUrgent': {
            // Faithful to the real agent: the pin is orthogonal to status and broadcast to
            // every device via workspaceUpdated.
            const ws = workspaces.find((w) => w.id === String(msg.workspaceId));
            if (ws) {
              ws.urgent = Boolean(msg.urgent);
              broadcast(ws);
            }
            break;
          }
          case 'attach': {
            attached = String(msg.workspaceId);
            const prior = holders.get(attached);
            if (prior && prior !== conn) {
              prior.send({ type: 'detached', workspaceId: attached, reason: 'opened-elsewhere' });
            }
            holders.set(attached, conn);
            send({ type: 'attached', workspaceId: attached });
            // Note: the UTF-8 output-decoding regression is guarded by the store unit test
            // (`hi─é` roundtrip); headless xterm doesn't reliably expose non-ASCII glyph
            // text to Playwright, so this E2E keeps the rendering assertion ASCII.
            // The id is echoed in the banner so a switch between workspaces is observable
            // in the rendered terminal (each session shows distinct content).
            // Include an OSC 8 hyperlink (a label carrying a hidden URL, like Claude Code's
            // file/doc links) so the E2E can assert it is clickable. Plain-text URLs are
            // covered by the WebLinksAddon; OSC 8 links need the terminal's linkHandler.
            const osc8 = '\x1b]8;;https://example.com/osc8\x1b\\OSC8LINK\x1b]8;;\x1b\\\r\n';
            send({ type: 'output', workspaceId: attached, data: Buffer.from(`TARFA_READY ${attached}\r\n${osc8}`, 'utf8').toString('base64') });
            const pending = openRequests.get(attached);
            if (pending) send({ type: 'openUrl', workspaceId: attached, ...pending });
            break;
          }
          case 'openUrlDone':
            if (openRequests.get(String(msg.workspaceId))?.id === msg.id) openRequests.delete(String(msg.workspaceId));
            break;
          case 'input':
            send({ type: 'output', workspaceId: attached, data: Buffer.from('echoed\r\n').toString('base64') });
            break;
          case 'putFile':
            // Faithful to the real agent: resolve by the message's workspaceId (NOT attach
            // state — a putFile can arrive before attach, e.g. a shared image flushed on open),
            // persist under <cwd>/.tmp/files, and reply with the relative path. (No real disk
            // write needed in the fake.)
            send({ type: 'fileStored', workspaceId: String(msg.workspaceId), path: `.tmp/files/${String(msg.name)}` });
            break;
          case 'create': {
            const projectPath = String(msg.projectPath);
            const command = String(msg.command);
            const boxed = boxes && msg.box === true;
            created.push({ projectPath, command, ...(msg.box === true ? { box: true as const } : {}) });
            const id = `perch-created-${created.length}`;
            const ws: FakeWorkspace = {
              machineId: 'agent-machine-id',
              id,
              name: projectPath.split('/').pop() || 'created',
              projectPath,
              command: boxed ? 'box' : command,
              ...(boxed ? { box: id } : {}),
              ...(msg.lead === true ? { lead: true as const } : {}),
              createdAt: 100 + created.length,
              lastActivityAt: 100 + created.length,
              status: 'needs-feedback',
            };
            workspaces.push(ws);
            broadcast(ws);
            break;
          }
          case 'close':
            send({ type: 'closed', workspaceId: String(msg.workspaceId) });
            break;
          case 'browseDir': {
            const path = String(msg.path);
            send({ type: 'dirEntries', path, subdirs: [`${path}/src`], files: [`${path}/README.md`, `${path}/logo.png`, `${path}/photo.png`, `${path}/report.pdf`, `${path}/clip.mp3`, `${path}/song-a.mp3`, `${path}/song-b.mp3`] });
            break;
          }
          case 'makeDir': {
            // Faithful to the real agent: create the folder, then reply with a dirEntries for
            // the new (empty) folder so the picker browses into it.
            const created = `${String(msg.parent)}/${String(msg.name)}`;
            send({ type: 'dirEntries', path: created, subdirs: [], files: [] });
            break;
          }
          case 'listLaunchers':
            send({ type: 'launchers', detected: ['claude'], custom: customLaunchers });
            break;
          case 'forgetLauncher':
            customLaunchers = customLaunchers.filter((c) => c !== msg.command);
            send({ type: 'launchers', detected: ['claude'], custom: customLaunchers });
            break;
          case 'listRoots':
            send({ type: 'roots', roots: ['/home/u/workspace'] });
            break;
          // Mirrors a machine with a ~/.tarfa/keyterms.txt dictation vocabulary.
          case 'listKeyterms':
            send({ type: 'keyterms', keyterms: ['Tarfa', 'HeliBoard'] });
            break;
          case 'readFile': {
            // Text only — media files are read with readMedia.
            const path = String(msg.path);
            // Markdown gets a heading so the viewer's rendered mode is exercised.
            const body = path.endsWith('.md')
              ? `# contents of ${path}\n\nsecond line\n`
              : `contents of ${path}\nsecond line\n`;
            send({
              type: 'fileContents',
              path,
              data: Buffer.from(body, 'utf8').toString('base64'),
              truncated: false,
              binary: false,
            });
            break;
          }
          case 'getDictationKeys':
            send({ type: 'dictationKeys', ...dictationKeys });
            break;
          // Faithful to the agent's checks (trim, no whitespace inside, at most 512); never echoes the key.
          case 'setDictationKey': {
            const provider = msg.provider as 'elevenlabs' | 'openrouter';
            if (msg.key === null) {
              delete dictationKeys[provider];
              send({ type: 'dictationKeySet', id: String(msg.id), provider, ok: true });
              break;
            }
            const key = String(msg.key).trim();
            const error = key === '' ? 'no key given' : /\s/.test(key) ? 'a key holds no whitespace' : key.length > 512 ? 'a key is at most 512 characters' : null;
            if (error === null) dictationKeys[provider] = key;
            send({ type: 'dictationKeySet', id: String(msg.id), provider, ok: error === null, ...(error === null ? {} : { error }) });
            break;
          }
          case 'callStart':
            send(callError ? { type: 'callEnded', id: String(msg.id), error: callError } : { type: 'callStarted', id: String(msg.id) });
            // 40 ms of Claude's voice, which the phone must acknowledge.
            if (!callError) send({ type: 'callAudio', id: String(msg.id), data: Buffer.alloc(1920, 40).toString('base64') });
            break;
          case 'callEnd':
            send({ type: 'callEnded', id: String(msg.id) });
            break;
          case 'lastReply':
            send({ type: 'lastReply', workspaceId: String(msg.workspaceId), text: lastReplies[String(msg.workspaceId)] ?? null });
            break;
          case 'listEnded':
            send({ type: 'ended', workspaces: ended });
            break;
          case 'resumeEnded': {
            const at = ended.findIndex((e) => e.id === String(msg.workspaceId));
            const row = ended[at];
            if (!row) {
              send({ type: 'error', code: 'not-found', message: 'this workspace is no longer in the recently ended list' });
            } else if (!row.resumable) {
              send({ type: 'error', code: 'not-resumable', message: "this workspace's conversation cannot be resumed" });
            } else {
              ended.splice(at, 1);
              const back: FakeWorkspace = { machineId: 'agent-machine-id', id: row.id, name: row.name, projectPath: row.projectPath, command: 'claude', createdAt: 1, lastActivityAt: Date.now(), status: 'parked' };
              workspaces.push(back);
              broadcast(back);
            }
            send({ type: 'ended', workspaces: ended });
            break;
          }
          case 'ping':
            // Faithful to the real agent: answer the liveness probe so the client's heartbeat
            // keeps the connection alive.
            send({ type: 'pong' });
            break;
          default:
            break;
        }
      };
      conn.onMessage((msg) => {
        received.push(msg);
        route(msg);
      });
      conn.onKeyAuthenticated(() => {
        authed = true;
        conn.send({ type: 'authResult', ok: true, credential: 'device', pushed: true });
        for (const type of ['list', 'listKeyterms']) route({ type });
      });
    };
    const server = {
      acceptPhoneSocket(socket: FrameSocket, staticPrivate: Uint8Array, options: NoiseClientConnectionOptions) {
        upgrades += 1;
        const features = takesKeys ? (options.features ?? FEATURES) : ['lastReply', 'dictationKeys'];
        const conn = new NoiseClientConnection(socket, staticPrivate, {
          ...options,
          features: [...features, ...(stages ? [AGENT_FEATURES.stages] : []), ...(boxes ? [AGENT_FEATURES.boxes] : []), ...(voiceCall ? [AGENT_FEATURES.voiceCall] : []), AGENT_FEATURES.boxGrants],
        });
        sessions.add(conn);
        conn.onClose(() => sessions.delete(conn));
        serve(noiseConn(conn));
      },
      refuseRevokedDevices(isRevoked: (x25519: string) => boolean) {
        for (const conn of sessions) if (conn.device && isRevoked(conn.device)) conn.refuse(REFUSAL.revoked);
      },
      broadcastDeviceEnrolled() {},
    };
    // Read at each socket, as a spec may set the addresses once the port is known.
    const gate = startDeviceGate({
      keys,
      server,
      store,
      pairings,
      log: () => undefined,
      rosterPollMs: 60_000,
      get phoneAddresses() {
        return phoneAddresses;
      },
    });
    const listener = await startPhoneListener({
      port: 0,
      gate,
      server,
      admission: new PhoneAdmission({ now: () => Date.now() }),
      // Every test is a fresh browser, so a new device key the agent must read the roster for;
      // the production limit (10 a minute) would answer a whole spec file busy.
      limiter: new DiskReadLimiter(() => Date.now(), 4, 10_000),
      log: () => undefined,
    });
    const port = listener.port;
    return {
      port,
      home,
      url: `ws://127.0.0.1:${port}/`,
      get upgrades() {
        return upgrades;
      },
      set upgrades(n: number) {
        upgrades = n;
      },
      get claudeVoice() {
        return claudeVoice;
      },
      get phoneAddresses() {
        return phoneAddresses;
      },
      set phoneAddresses(list: string[] | undefined) {
        phoneAddresses = list;
      },
      set claudeVoice(on: boolean) {
        claudeVoice = on;
      },
      lastReplies,
      dictationKeys,
      ended,
      get takesKeys() {
        return takesKeys;
      },
      set takesKeys(on: boolean) {
        takesKeys = on;
      },
      get stages() {
        return stages;
      },
      set stages(list: ProjectStage[] | undefined) {
        stages = list;
      },
      get boxes() {
        return boxes;
      },
      set boxes(on: boolean) {
        boxes = on;
      },
      get voiceCall() {
        return voiceCall;
      },
      set voiceCall(on: boolean) {
        voiceCall = on;
      },
      get callError() {
        return callError;
      },
      set callError(error: string | null) {
        callError = error;
      },
      created,
      received,
      askGrant: (request) => {
        grantRequests.push(request);
        grantOutcomes.set(request.id, { request, outcome: 'waiting' });
        broadcastGrants();
      },
      grantDecisions,
      grantRuns,
      openUrl: (workspaceId, id, url) => {
        openRequests.set(workspaceId, { id, url });
        holders.get(workspaceId)?.send({ type: 'openUrl', workspaceId, id, url });
      },
      sendOutput: (workspaceId, data) => {
        holders.get(workspaceId)?.send({
          type: 'output', workspaceId, data: Buffer.from(data).toString('base64'),
        });
      },
      browserReceived,
      browserSessions,
      agentKey: keys.x25519.publicKey,
      clientLogs,
      mediaOverrides,
      newPairing: async (state = 'live') => {
        const secret = generatePairingSecret();
        const past = new Date(Date.now() - 60_000).toISOString();
        await pairings.update((list) => {
          if (state === 'live') return addPairing(list, secret, new Date());
          return [...list, state === 'used' ? { secret, expiresAt: past, usedAt: past, usedBy: 'another-device' } : { secret, expiresAt: past }];
        });
        return secret;
      },
      revokeAll: async () => {
        await store.update((roster) => roster.devices.reduce((r, d) => revokeDevice(r, d.id, new Date()).roster, roster));
        await gate.pollRoster();
      },
      holdList: () => {
        heldLists = [];
        return () => {
          const replies = heldLists ?? [];
          heldLists = null;
          replies.forEach((reply) => reply());
        };
      },
      closeBrowserSockets: () => {
        for (const [conn, streams] of openStreams) {
          for (const stream of streams.keys()) conn.send({ type: 'browserClosed', stream });
          streams.clear();
        }
        browserHolders.clear();
      },
      close: async () => {
        gate.stop();
        await listener.close();
        await idle();
        await rm(home, { recursive: true, force: true });
      },
    };
  }
}
