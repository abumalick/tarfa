import { z } from 'zod';
import { WORKSPACE_STATUSES, migrateWorkspaceStatus, type WorkspaceStatus } from '../domain/workspace-status';
import type { Workspace } from '../domain/workspace';
import { sessionAgentMessageSchemas, sessionClientMessageSchemas } from './session-channels';
import { stageKindSchema } from '../domain/stage';
import { isOpenableUrl } from '../domain/openable-url';

const workspaceStatusSchema = z.preprocess(
  migrateWorkspaceStatus,
  z.enum(WORKSPACE_STATUSES as unknown as [WorkspaceStatus, ...WorkspaceStatus[]]),
);

export const workspaceSchema = z.object({
  machineId: z.string(),
  id: z.string(),
  name: z.string(),
  projectPath: z.string(),
  command: z.string(),
  createdAt: z.number(),
  lastActivityAt: z.number(),
  status: workspaceStatusSchema,
  // Optional GitHub owner/repo (parsed from the origin remote by the agent). `.optional()`
  // keeps a version-skewed rollout safe: an old agent omits it, a new one includes it.
  github: z
    .object({ owner: z.string(), repo: z.string(), ownerType: z.enum(['user', 'org']).optional() })
    .optional(),
  // Manual "pin to top of its status group" flag. `.optional()` keeps a version-skewed
  // rollout safe: an old agent omits it and the PWA reads it as not-urgent.
  urgent: z.boolean().optional(),
  lead: z.literal(true).optional().catch(undefined),
  // The name Claude Code's session registry gives the session running in this workspace.
  // `.optional()` keeps a version-skewed rollout safe: an old agent omits it and the PWA
  // simply shows no badge. It must be declared here or zod strips it off the wire.
  agentAddress: z.string().optional(),
  parentId: z.string().optional(),
  box: z.string().optional().catch(undefined),
  waitingOn: z.literal('parent').optional(),
  asking: z.boolean().optional(),
  // Lenient: a malformed value is dropped, never failing the whole workspace list.
  stage: z
    .object({ name: z.string(), kind: stageKindSchema, since: z.number() })
    .optional()
    .catch(undefined),
  stages: z.array(z.object({ name: z.string(), kind: stageKindSchema })).optional().catch(undefined),
  waiting: z.literal(true).optional().catch(undefined),
  turnEnded: z.literal(true).optional().catch(undefined),
  project: z
    .object({
      root: z.string(),
      color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().catch(undefined),
      source: z.enum(['project', 'company']).optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
});

// Compile-time guarantee that the schema and the domain type stay in sync.
type Equals<A, B> = A extends B ? (B extends A ? true : false) : false;
const _workspaceMatchesDomain: Equals<z.infer<typeof workspaceSchema>, Workspace> = true;
void _workspaceMatchesDomain;

const dim = z.number().int().positive();

// A live agent-browser session on the agent's machine, viewable through the session's
// `browser` side channel (see session-channels.ts).
export const browserSessionSchema = z.object({ name: z.string() });
export type BrowserSession = z.infer<typeof browserSessionSchema>;

// A machine's current load, pushed by the agent on a timer. `limit` is the usage against
// the per-user cgroup cap when the machine has one: on a capped machine that ceiling is
// what the sessions actually run against, and physical RAM alone can look comfortable
// while it is nearly reached. `stallPercent` is the kernel's PSI `some avg10` for that
// cgroup — unlike the usage ratio (which counts reclaimable page cache and sits high on a
// healthy machine) it only rises when reclaim is costing real time, so the UI colours on it.
export const machineStatsSchema = z.object({
  cpuPercent: z.number(),
  memory: z.object({ usedBytes: z.number(), totalBytes: z.number() }),
  swapUsedBytes: z.number(),
  limit: z
    .object({
      usedBytes: z.number(),
      totalBytes: z.number(),
      stallPercent: z.number().optional(),
      // The kill line. `totalBytes` is min(high, max) — the throttle line the machine is
      // normally pinned against — so headroom, which measures the distance to an OOM kill,
      // needs `memory.max` separately. Absent when the cgroup sets no hard limit.
      maxBytes: z.number().optional(),
      // Page cache plus reclaimable slab, less mapped file pages: memory the kernel can
      // hand back without killing anything. This is what makes `usedBytes` sitting at the
      // ceiling harmless, and what headroom adds to the distance-to-max.
      reclaimableBytes: z.number().optional(),
      // Cumulative `memory.events` oom_kill for the cgroup. The client keeps the first
      // value it sees per connection and colours on the delta, so the agent stays dumb.
      oomKills: z.number().optional(),
    })
    .optional(),
});
export type MachineStats = z.infer<typeof machineStatsSchema>;

export const dictationProviderSchema = z.enum(['elevenlabs', 'openrouter']);

export const clientMessageSchema = z.discriminatedUnion('type', [
  // `token` carries a `tarfa pair` code for a new phone, or nothing (an enrolled key needs none).
  z.object({ type: z.literal('auth'), token: z.string() }),
  z.object({ type: z.literal('list') }),
  z.object({ type: z.literal('getRecentPaths') }),
  z.object({ type: z.literal('browseDir'), path: z.string() }),
  // Create a new directory named `name` inside the already-browsed `parent`. The agent
  // authorizes it against the same allowed-roots set as browseDir, then replies with a
  // `dirEntries` for the new (empty) folder so the picker browses into it.
  z.object({ type: z.literal('makeDir'), parent: z.string(), name: z.string() }),
  z.object({ type: z.literal('listRoots') }),
  // No longer answered; kept so an agent does not refuse it from an older PWA.
  z.object({ type: z.literal('listCommands') }),
  z.object({ type: z.literal('listLaunchers') }),
  z.object({ type: z.literal('forgetLauncher'), command: z.string() }),
  z.object({ type: z.literal('listKeyterms') }),
  // Asked only of an agent whose authResult lists AGENT_FEATURES.dictationKeys.
  z.object({ type: z.literal('getDictationKeys') }),
  // Store (`key`) or remove (`null`) one of the machine's dictation keys, as `tarfa dictation-key`
  // does. Sent only to an agent whose authResult lists AGENT_FEATURES.setDictationKey; the key is
  // checked by the agent, which answers `dictationKeySet` with the same `id`, so a late answer to
  // an earlier save is never taken for this one's.
  z.object({ type: z.literal('setDictationKey'), id: z.string(), provider: dictationProviderSchema, key: z.string().nullable() }),
  z.object({ type: z.literal('readFile'), path: z.string() }),
  z.object({ type: z.literal('attach'), workspaceId: z.string(), cols: dim, rows: dim }),
  z.object({ type: z.literal('detach'), workspaceId: z.string() }),
  z.object({ type: z.literal('input'), workspaceId: z.string(), data: z.string() }),
  z.object({ type: z.literal('putFile'), workspaceId: z.string(), name: z.string(), data: z.string() }),
  // A dictation streamed as it is spoken: 16 kHz mono s16le PCM (base64) the agent plays into
  // the machine's virtual mic while holding space in the workspace, so Claude Code's /voice
  // transcribes it. `id` names the dictation, so a late reply to an older one is never taken for
  // the current one's. Answered with one `voiceDone`; an older agent answers `bad_message`.
  z.object({ type: z.literal('voiceStart'), workspaceId: z.string(), id: z.string() }),
  z.object({ type: z.literal('voiceChunk'), id: z.string(), data: z.string() }),
  z.object({ type: z.literal('voiceEnd'), id: z.string() }),
  // Throw the dictation away: Claude writes nothing. Sent only to an agent whose authResult names
  // the `voiceCancel` feature (an older one would drop it, and Claude would type what it heard).
  z.object({ type: z.literal('voiceCancel'), id: z.string() }),
  // A spoken call with Claude Code (its own `/voice call`), heard and spoken through the phone.
  // `callAudio` is the phone's microphone, 16 kHz mono s16le PCM (base64), sent from `callStarted`
  // on, silence included: an agent that hears nothing for a while takes the phone for gone.
  // `callAck` answers each `callAudio` the agent sent, which is the reply audio's backpressure.
  // Sent only to an agent whose authResult names the `voiceCall` feature.
  z.object({ type: z.literal('callStart'), workspaceId: z.string(), id: z.string() }),
  z.object({ type: z.literal('callAudio'), id: z.string(), data: z.string() }),
  z.object({ type: z.literal('callAck'), id: z.string() }),
  z.object({ type: z.literal('callEnd'), id: z.string() }),
  // The text of Claude's last reply in a workspace, read aloud on the phone. Sent only to an agent
  // whose authResult names the `lastReply` feature.
  z.object({ type: z.literal('lastReply'), workspaceId: z.string() }),
  // The recently ended workspaces, and bringing one back (it comes back parked, and opening it
  // resumes its conversation). Sent only to an agent whose authResult names `endedWorkspaces`.
  z.object({ type: z.literal('listEnded') }),
  z.object({ type: z.literal('resumeEnded'), workspaceId: z.string() }),
  z.object({ type: z.literal('resize'), workspaceId: z.string(), cols: dim, rows: dim }),
  // `remember` is set only when the command came from the Custom field: the agent then adds it
  // to the machine's launcher list. Additive, so an older agent just ignores it.
  // `box`: run Claude Code in a box of the machine's box VM; sent only to an agent whose
  // authResult names `boxes`. `lead`: make it the machine's lead (see setLead), under the same feature.
  z.object({ type: z.literal('create'), projectPath: z.string(), command: z.string(), remember: z.boolean().optional(), box: z.boolean().optional(), lead: z.boolean().optional() }),
  z.object({ type: z.literal('close'), workspaceId: z.string() }),
  // `waiting` with `working` is the "Waiting" pick: the turn reads as over, as after one held on
  // background work. Sent only to an agent whose authResult names `setWaiting`.
  z.object({
    type: z.literal('setStatus'),
    workspaceId: z.string(),
    status: workspaceStatusSchema,
    waiting: z.literal(true).optional().catch(undefined),
  }),
  // Move a workspace to the named stage of its project's list. Sent only to an agent whose
  // authResult lists AGENT_FEATURES.stages.
  z.object({ type: z.literal('setStage'), workspaceId: z.string(), stage: z.string() }),
  // Manually pin/unpin a workspace to the top of its status group. Orthogonal to setStatus;
  // the agent's onChange broadcasts the refreshed workspace to every device.
  z.object({ type: z.literal('setUrgent'), workspaceId: z.string(), urgent: z.boolean() }),
  // Make a workspace the machine's lead (or stop it being one), which takes the role from the one
  // that had it. Sent only to an agent whose authResult lists AGENT_FEATURES.lead.
  z.object({ type: z.literal('setLead'), workspaceId: z.string(), lead: z.boolean() }),
  // Start an agent-browser session named after the workspace. Old agents answer with their
  // generic unknown-message error; the PWA only offers this once the agent has proven
  // support by sending `browserSessions`.
  z.object({ type: z.literal('startBrowser'), workspaceId: z.string() }),
  // The phone opened or dismissed the openUrl card with this id; a newer request is kept.
  z.object({ type: z.literal('openUrlDone'), workspaceId: z.string(), id: z.string() }),
  // Approve or deny a boxed workspace's pending grant request (`grantRequests`). Sent only to an
  // agent whose authResult lists AGENT_FEATURES.boxGrants.
  z.object({ type: z.literal('decideGrant'), id: z.string(), approve: z.boolean() }),
  // A boxed workspace's grant history (`grantHistory`); same feature as decideGrant.
  z.object({ type: z.literal('grantHistory'), workspaceId: z.string() }),
  // Liveness probe: the PWA pings periodically so it can detect a half-open socket that
  // never fires a `close` event (common on mobile) and force a reconnect. The agent answers
  // with `pong`.
  z.object({ type: z.literal('ping') }),
  ...sessionClientMessageSchemas,
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

export const detachReasonSchema = z.enum(['opened-elsewhere', 'closed', 'error']);
export type DetachReason = z.infer<typeof detachReasonSchema>;

// The agent's protocol, named on every accepted authResult so a PWA can tell an agent too old for
// it. Bumped only when a PWA must refuse an older agent.
export const PROTOCOL_VERSION = 1;

// The sample rate of the reply audio in a voice call.
export const CALL_REPLY_RATE = 24_000;

export const AGENT_FEATURES = {
  lastReply: 'lastReply',
  dictationKeys: 'dictationKeys',
  setDictationKey: 'setDictationKey',
  addresses: 'addresses',
  voiceCancel: 'voiceCancel',
  openUrl: 'openUrl',
  stages: 'stages',
  projectColors: 'projectColors',
  boxes: 'boxes',
  setWaiting: 'setWaiting',
  voiceCall: 'voiceCall',
  lead: 'lead',
  boxGrants: 'boxGrants',
  endedWorkspaces: 'endedWorkspaces',
} as const;

// A workspace that ended without a Tarfa close in the last days (its process exited: killed for
// memory, crashed, or quit). `resumable`: its Claude conversation can be picked back up.
export const endedWorkspaceSchema = z.object({
  id: z.string(),
  name: z.string(),
  projectPath: z.string(),
  endedAt: z.number(),
  resumable: z.boolean(),
});
export type EndedWorkspace = z.infer<typeof endedWorkspaceSchema>;

// A boxed workspace asked for one of its role's grants (README "Grants" in packages/box). Everything
// but `reason` comes from the host; `reason` is the box's own text, untrusted, shown as such.
export const grantRequestSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  role: z.string(),
  grant: z.string(),
  label: z.string(),
  minutes: z.number().int().positive(),
  reason: z.string(),
  askedAt: z.string(),
});
export type GrantRequest = z.infer<typeof grantRequestSchema>;

// One line of a boxed workspace's grant history: a request and what became of it, or a command
// the box ran under a grant. `reason` and `stdin` are the box's own text.
export const grantHistoryEntrySchema = z.discriminatedUnion('kind', [
  grantRequestSchema.extend({
    kind: z.literal('request'),
    outcome: z.enum(['waiting', 'approved', 'denied', 'failed', 'dropped']),
    decidedAt: z.string().optional(),
    until: z.string().optional(),
  }),
  z.object({
    kind: z.literal('run'),
    at: z.string(),
    grant: z.string(),
    command: z.array(z.string()),
    stdin: z.string().optional(),
    code: z.number().nullable().optional(),
  }),
]);
export type GrantHistoryEntry = z.infer<typeof grantHistoryEntrySchema>;

export const agentMessageSchema = z.discriminatedUnion('type', [
  // `credential` is what authenticated the session (`token` only from an agent from before token
  // enrolment was removed); `enrolled` says the device key is enrolled (written), so the phone
  // forgets its pairing secret. Both optional: an older agent sends neither.
  // `pushed`: the agent served the phone at once (its hello asked) and has sent the opening replies
  // (workspaces, keyterms) behind it, so the phone does not ask for them.
  z.object({
    type: z.literal('authResult'),
    ok: z.boolean(),
    credential: z.enum(['device', 'pairing', 'token']).optional().catch(undefined),
    enrolled: z.boolean().optional().catch(undefined),
    pushed: z.literal(true).optional().catch(undefined),
    // `features` names what this agent answers beyond the protocol, so the PWA offers a control
    // only to an agent that supports it (a worktree agent shares a release's version number).
    // `addresses`: where phones reach this agent now (its TARFA_PHONE_ADDRESSES), which a phone
    // adopts only once it has connected through each one.
    agent: z
      .object({
        protocol: z.number().int(),
        version: z.string().optional(),
        features: z.array(z.string()).optional().catch(undefined),
        addresses: z.array(z.string()).optional().catch(undefined),
      })
      .optional()
      .catch(undefined),
  }),
  // `claudeVoice`: whether this machine can play a Claude voice dictation (see voiceStart).
  // An older agent omits it, and the PWA then treats Claude voice as unavailable there.
  z.object({ type: z.literal('workspaces'), workspaces: z.array(workspaceSchema), claudeVoice: z.boolean().optional() }),
  z.object({ type: z.literal('workspaceUpdated'), workspace: workspaceSchema }),
  z.object({ type: z.literal('recentPaths'), paths: z.array(z.string()) }),
  // The agent's configured project roots — the folder picker's top-level browse points.
  // `roots` is additive: older agents omit it, so it defaults to [] rather than letting the
  // strict client parser drop the whole message during a version-skewed rollout.
  z.object({ type: z.literal('roots'), roots: z.array(z.string()).default([]) }),
  // What the Create Workspace command list offers on this machine: the known CLIs found
  // installed (`claude`, `codex`) and the custom commands launched here before. Additive like
  // `roots`: an older agent never sends it and the PWA keeps its fixed list.
  z.object({ type: z.literal('launchers'), detected: z.array(z.string()).default([]), custom: z.array(z.string()).default([]) }),
  // The agent machine's dictation vocabulary (~/.tarfa/keyterms.txt), passed to ElevenLabs as
  // keyterms so jargon transcribes correctly. Additive like `roots`: older agents omit it,
  // so it defaults to [] instead of letting the strict client parser drop the whole message.
  z.object({ type: z.literal('keyterms'), keyterms: z.array(z.string()).default([]) }),
  // The dictation provider keys the agent's operator stored (~/.tarfa/dictation-keys.json), sent
  // only in reply to getDictationKeys. A key the agent does not hold is absent.
  z.object({
    type: z.literal('dictationKeys'),
    elevenlabs: z.string().optional().catch(undefined),
    openrouter: z.string().optional().catch(undefined),
  }),
  // The answer to setDictationKey. `error` is the agent's fixed wording of a refusal and never
  // holds the key.
  z.object({ type: z.literal('dictationKeySet'), id: z.string(), provider: dictationProviderSchema, ok: z.boolean(), error: z.string().optional() }),
  // `files` is additive: older agents that predate it omit the field, so it defaults to []
  // (a strictly-required field would make the strict client parser silently drop their
  // dirEntries during a version-skewed rollout, hanging the browser on "Loading…").
  z.object({ type: z.literal('dirEntries'), path: z.string(), subdirs: z.array(z.string()), files: z.array(z.string()).default([]) }),
  // `truncated`/`binary` are additive: older agents omit them, so they default to false (a
  // strictly-required field would make the strict client parser drop the whole message
  // during a version-skewed rollout).
  z.object({
    type: z.literal('fileContents'),
    path: z.string(),
    data: z.string(),
    truncated: z.boolean().default(false),
    binary: z.boolean().default(false),
  }),
  z.object({ type: z.literal('attached'), workspaceId: z.string() }),
  z.object({ type: z.literal('output'), workspaceId: z.string(), data: z.string() }),
  z.object({ type: z.literal('fileStored'), workspaceId: z.string(), path: z.string() }),
  // `text` is null when the agent holds no reply for that workspace (none since it started, or not Claude).
  z.object({ type: z.literal('lastReply'), workspaceId: z.string(), text: z.string().nullable() }),
  z.object({ type: z.literal('ended'), workspaces: z.array(endedWorkspaceSchema).default([]) }),
  z.object({ type: z.literal('voiceDone'), id: z.string(), ok: z.boolean(), error: z.string().optional() }),
  z.object({ type: z.literal('callStarted'), id: z.string() }),
  // Claude's voice in a call: CALL_REPLY_RATE mono s16le PCM (base64), with the silence left out.
  z.object({ type: z.literal('callAudio'), id: z.string(), data: z.string() }),
  // The call is over, whoever ended it; `error` says why when it did not end on purpose.
  z.object({ type: z.literal('callEnded'), id: z.string(), error: z.string().optional() }),
  z.object({ type: z.literal('detached'), workspaceId: z.string(), reason: detachReasonSchema }),
  z.object({ type: z.literal('closed'), workspaceId: z.string() }),
  // A program in the workspace asked for a browser (BROWSER → tarfa-open.sh). Sent to the device
  // viewing it, and again on each attach until that device answers openUrlDone. The URL is checked
  // here too, so a phone never puts anything but a web page in a link.
  z.object({ type: z.literal('openUrl'), workspaceId: z.string(), id: z.string(), url: z.string().refine(isOpenableUrl) }),
  // A phone was just enrolled on this machine (a pairing code), told to every other
  // phone connected to it: a device nobody meant to add must not go unnoticed. An older PWA drops
  // the unknown type.
  z.object({ type: z.literal('deviceEnrolled'), id: z.string(), name: z.string(), at: z.string() }),
  z.object({ type: z.literal('error'), code: z.string(), message: z.string() }),
  // Live agent-browser sessions, sent after every `workspaces` reply. `sessions` defaults
  // to [] so a skewed sender omitting it can't make the strict client parser drop the
  // whole message.
  z.object({ type: z.literal('browserSessions'), sessions: z.array(browserSessionSchema).default([]) }),
  // The agent machine's current CPU/memory load (see machineStatsSchema). Pushed on a
  // timer while at least one client is connected; an agent that predates it simply never
  // sends one and the PWA shows no load strip for that machine.
  z.object({ type: z.literal('stats'), stats: machineStatsSchema }),
  // Reply to the client's liveness `ping` (see clientMessageSchema).
  z.object({ type: z.literal('pong') }),
  // Every grant request waiting for a phone's decision, sent whenever the set changes and after
  // every `workspaces` reply. Only from an agent whose authResult lists AGENT_FEATURES.boxGrants.
  z.object({ type: z.literal('grantRequests'), requests: z.array(grantRequestSchema).default([]) }),
  // The answer to decideGrant: `error` is the agent's fixed wording of why it did not apply.
  z.object({ type: z.literal('grantDecided'), id: z.string(), approved: z.boolean(), ok: z.boolean(), error: z.string().optional() }),
  // The answer to grantHistory, oldest first.
  z.object({ type: z.literal('grantHistory'), workspaceId: z.string(), entries: z.array(grantHistoryEntrySchema).default([]) }),
  ...sessionAgentMessageSchemas,
]);
export type AgentMessage = z.infer<typeof agentMessageSchema>;

export function parseClientMessage(raw: unknown): ClientMessage {
  return clientMessageSchema.parse(raw);
}

export function parseAgentMessage(raw: unknown): AgentMessage {
  return agentMessageSchema.parse(raw);
}
