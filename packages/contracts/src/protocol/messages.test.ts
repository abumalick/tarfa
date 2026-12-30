import { describe, it, expect } from 'vitest';
import {
  parseClientMessage,
  parseAgentMessage,
  workspaceSchema,
  AGENT_FEATURES,
} from './messages';
import type { Workspace } from '../domain/workspace';

const sampleWorkspace: Workspace = {
  machineId: 'mini',
  id: 'perch-ab12cd',
  name: 'tarfa',
  projectPath: '/home/u/workspace/perch',
  command: 'claude',
  createdAt: 1_700_000_000_000,
  lastActivityAt: 1_700_000_001_000,
  status: 'needs-feedback',
};

describe('clientMessageSchema', () => {
  it('parses a valid attach message', () => {
    const msg = parseClientMessage({ type: 'attach', workspaceId: 'perch-ab12cd', cols: 80, rows: 24 });
    expect(msg).toEqual({ type: 'attach', workspaceId: 'perch-ab12cd', cols: 80, rows: 24 });
  });

  it('parses create without a machineId', () => {
    expect(parseClientMessage({ type: 'create', projectPath: '/p', command: 'claude' })).toEqual({
      type: 'create',
      projectPath: '/p',
      command: 'claude',
    });
  });

  it('rejects an unknown message type', () => {
    expect(() => parseClientMessage({ type: 'frobnicate' })).toThrow();
  });

  it('parses a listCommands message', () => {
    expect(parseClientMessage({ type: 'listCommands' })).toEqual({ type: 'listCommands' });
  });

  it('parses create with and without the remember flag', () => {
    expect(parseClientMessage({ type: 'create', projectPath: '/p', command: 'pi' })).toEqual({
      type: 'create',
      projectPath: '/p',
      command: 'pi',
    });
    expect(parseClientMessage({ type: 'create', projectPath: '/p', command: 'pi', remember: true })).toMatchObject({
      remember: true,
    });
  });

  it('parses create with the box flag, which is optional', () => {
    expect(parseClientMessage({ type: 'create', projectPath: '/p', command: 'claude', box: true })).toMatchObject({ box: true });
    expect(parseClientMessage({ type: 'create', projectPath: '/p', command: 'claude' })).not.toHaveProperty('box');
  });

  it('parses listLaunchers and forgetLauncher', () => {
    expect(parseClientMessage({ type: 'listLaunchers' })).toEqual({ type: 'listLaunchers' });
    expect(parseClientMessage({ type: 'forgetLauncher', command: 'pi' })).toEqual({
      type: 'forgetLauncher',
      command: 'pi',
    });
    expect(() => parseClientMessage({ type: 'forgetLauncher' })).toThrow();
  });

  it('rejects non-positive terminal dimensions', () => {
    expect(() => parseClientMessage({ type: 'attach', workspaceId: 'x', cols: 0, rows: 24 })).toThrow();
  });

  it('rejects non-positive resize dimensions', () => {
    expect(() => parseClientMessage({ type: 'resize', workspaceId: 'x', cols: 0, rows: 24 })).toThrow();
  });

  it('parses a readFile message', () => {
    expect(parseClientMessage({ type: 'readFile', path: '/p/a.txt' })).toEqual({
      type: 'readFile',
      path: '/p/a.txt',
    });
  });

  it('parses a setStatus message', () => {
    expect(parseClientMessage({ type: 'setStatus', workspaceId: 'perch-ab12cd', status: 'blocked' })).toEqual({
      type: 'setStatus',
      workspaceId: 'perch-ab12cd',
      status: 'blocked',
    });
  });

  it('parses the Waiting pick, a setStatus `working` with `waiting`, and drops a malformed flag', () => {
    expect(parseClientMessage({ type: 'setStatus', workspaceId: 'perch-ab12cd', status: 'working', waiting: true })).toEqual({
      type: 'setStatus',
      workspaceId: 'perch-ab12cd',
      status: 'working',
      waiting: true,
    });
    expect(parseClientMessage({ type: 'setStatus', workspaceId: 'perch-ab12cd', status: 'working', waiting: 'yes' })).toEqual({
      type: 'setStatus',
      workspaceId: 'perch-ab12cd',
      status: 'working',
    });
  });

  it('rejects a setStatus message with an unknown status', () => {
    expect(() =>
      parseClientMessage({ type: 'setStatus', workspaceId: 'perch-ab12cd', status: 'busy' }),
    ).toThrow();
  });

  it('parses a setUrgent message', () => {
    expect(parseClientMessage({ type: 'setUrgent', workspaceId: 'perch-ab12cd', urgent: true })).toEqual({
      type: 'setUrgent',
      workspaceId: 'perch-ab12cd',
      urgent: true,
    });
  });

  it('rejects a setUrgent message with a non-boolean urgent', () => {
    expect(() =>
      parseClientMessage({ type: 'setUrgent', workspaceId: 'perch-ab12cd', urgent: 'yes' }),
    ).toThrow();
  });

  it('parses a listRoots message', () => {
    expect(parseClientMessage({ type: 'listRoots' })).toEqual({ type: 'listRoots' });
  });

  it('parses a makeDir message', () => {
    expect(parseClientMessage({ type: 'makeDir', parent: '/p', name: 'new-folder' })).toEqual({
      type: 'makeDir',
      parent: '/p',
      name: 'new-folder',
    });
  });

  it('parses a putFile message', () => {
    const msg = { type: 'putFile', workspaceId: 'perch-a', name: 'pasted-image.png', data: 'AAAA' };
    expect(parseClientMessage(msg)).toEqual(msg);
  });

  it('parses the voice stream messages', () => {
    for (const msg of [
      { type: 'voiceStart', workspaceId: 'perch-a', id: 'v1' },
      { type: 'voiceChunk', id: 'v1', data: 'AAAA' },
      { type: 'voiceEnd', id: 'v1' },
      { type: 'voiceCancel', id: 'v1' },
    ]) {
      expect(parseClientMessage(msg)).toEqual(msg);
    }
  });

  it('parses a ping message', () => {
    expect(parseClientMessage({ type: 'ping' })).toEqual({ type: 'ping' });
  });

  it('parses a startBrowser message', () => {
    expect(parseClientMessage({ type: 'startBrowser', workspaceId: 'perch-ab12cd' })).toEqual({
      type: 'startBrowser',
      workspaceId: 'perch-ab12cd',
    });
  });

  it('rejects the removed authed-browser messages', () => {
    // The shared `authed` session was dropped for per-site `--restore` sessions; the
    // protocol no longer carries them.
    expect(() => parseClientMessage({ type: 'startAuthedBrowser' })).toThrow();
    expect(() => parseClientMessage({ type: 'saveAuthedBrowser' })).toThrow();
  });
});

describe('agentMessageSchema', () => {
  it('parses grantRequests, grantDecided and decideGrant', () => {
    const request = { id: 'g1', workspaceId: 'tarfa-3', role: 'web-dev', grant: 'prod-read', label: 'Read the production database', minutes: 30, reason: 'check one row', askedAt: '2026-12-25T10:00:00.000Z' };
    expect(parseAgentMessage({ type: 'grantRequests', requests: [request] })).toEqual({ type: 'grantRequests', requests: [request] });
    expect(parseAgentMessage({ type: 'grantRequests' })).toEqual({ type: 'grantRequests', requests: [] });
    expect(() => parseAgentMessage({ type: 'grantRequests', requests: [{ ...request, minutes: 0 }] })).toThrow();
    expect(parseAgentMessage({ type: 'grantDecided', id: 'g1', approved: true, ok: true })).toEqual({ type: 'grantDecided', id: 'g1', approved: true, ok: true });
    expect(parseClientMessage({ type: 'decideGrant', id: 'g1', approve: false })).toEqual({ type: 'decideGrant', id: 'g1', approve: false });
    expect(() => parseClientMessage({ type: 'decideGrant', id: 'g1' })).toThrow();
  });

  it('parses grantHistory, a request and a run', () => {
    const request = { kind: 'request', id: 'g1', workspaceId: 'tarfa-3', role: 'web-dev', grant: 'prod-read', label: 'Read', minutes: 30, reason: 'why', askedAt: '2026-12-25T10:00:00.000Z', outcome: 'approved', decidedAt: '2026-12-25T11:00:00.000Z', until: '2026-12-25T11:30:00.000Z' };
    const run = { kind: 'run', at: '2026-12-25T11:01:00.000Z', grant: 'prod-read', command: ['sql'], stdin: 'select 1', code: 0 };
    expect(parseAgentMessage({ type: 'grantHistory', workspaceId: 'tarfa-3', entries: [request, run] })).toEqual({ type: 'grantHistory', workspaceId: 'tarfa-3', entries: [request, run] });
    expect(parseAgentMessage({ type: 'grantHistory', workspaceId: 'tarfa-3' })).toEqual({ type: 'grantHistory', workspaceId: 'tarfa-3', entries: [] });
    expect(() => parseAgentMessage({ type: 'grantHistory', workspaceId: 'w', entries: [{ ...request, outcome: 'lapsed' }] })).toThrow();
    expect(parseClientMessage({ type: 'grantHistory', workspaceId: 'tarfa-3' })).toEqual({ type: 'grantHistory', workspaceId: 'tarfa-3' });
  });

  it('parses deviceEnrolled, the notice a new phone paired', () => {
    const msg = { type: 'deviceEnrolled', id: 'c590-c6a1-9f8d', name: 'Android · Chrome', at: '2026-11-05T10:00:00.000Z' };
    expect(parseAgentMessage(msg)).toEqual(msg);
    expect(() => parseAgentMessage({ type: 'deviceEnrolled', id: 'x' })).toThrow();
  });

  it('parses a fileStored message', () => {
    const msg = { type: 'fileStored', workspaceId: 'perch-a', path: '.tmp/files/pasted-image.png' };
    expect(parseAgentMessage(msg)).toEqual(msg);
  });

  it('parses the voice call messages, both ways', () => {
    for (const m of [
      { type: 'callStart', workspaceId: 'perch-a', id: 'c1' },
      { type: 'callAudio', id: 'c1', data: 'AAAA' },
      { type: 'callAck', id: 'c1' },
      { type: 'callEnd', id: 'c1' },
    ]) {
      expect(parseClientMessage(m)).toEqual(m);
    }
    for (const m of [
      { type: 'callStarted', id: 'c1' },
      { type: 'callAudio', id: 'c1', data: 'AAAA' },
      { type: 'callEnded', id: 'c1' },
      { type: 'callEnded', id: 'c1', error: 'why' },
    ]) {
      expect(parseAgentMessage(m)).toEqual(m);
    }
  });

  it('parses voiceDone, with and without an error', () => {
    const ok = { type: 'voiceDone', id: 'v1', ok: true };
    const failed = { type: 'voiceDone', id: 'v1', ok: false, error: 'busy' };
    expect(parseAgentMessage(ok)).toEqual(ok);
    expect(parseAgentMessage(failed)).toEqual(failed);
  });

  it('parses a workspaces snapshot', () => {
    const msg = parseAgentMessage({ type: 'workspaces', workspaces: [sampleWorkspace] });
    expect(msg).toEqual({ type: 'workspaces', workspaces: [sampleWorkspace] });
  });

  it('parses dirEntries with subdirs and files', () => {
    const msg = parseAgentMessage({
      type: 'dirEntries',
      path: '/p',
      subdirs: ['/p/src'],
      files: ['/p/README.md'],
    });
    expect(msg).toEqual({ type: 'dirEntries', path: '/p', subdirs: ['/p/src'], files: ['/p/README.md'] });
  });

  it('defaults dirEntries files to [] when an older agent omits them', () => {
    expect(parseAgentMessage({ type: 'dirEntries', path: '/p', subdirs: ['/p/a'] })).toEqual({
      type: 'dirEntries',
      path: '/p',
      subdirs: ['/p/a'],
      files: [],
    });
  });

  it('parses a roots message', () => {
    expect(parseAgentMessage({ type: 'roots', roots: ['/home/u/workspace', '/srv/code'] })).toEqual({
      type: 'roots',
      roots: ['/home/u/workspace', '/srv/code'],
    });
  });

  it('defaults roots to [] when an older agent omits them', () => {
    expect(parseAgentMessage({ type: 'roots' })).toEqual({ type: 'roots', roots: [] });
  });

  it('keeps whether Claude voice works on the machine, which an older agent omits', () => {
    expect(parseAgentMessage({ type: 'workspaces', workspaces: [], claudeVoice: true })).toEqual({
      type: 'workspaces',
      workspaces: [],
      claudeVoice: true,
    });
    expect(parseAgentMessage({ type: 'workspaces', workspaces: [] })).toEqual({ type: 'workspaces', workspaces: [] });
  });

  it('parses a launchers message and defaults both lists for an older agent', () => {
    expect(parseAgentMessage({ type: 'launchers', detected: ['claude'], custom: ['pi'] })).toEqual({
      type: 'launchers',
      detected: ['claude'],
      custom: ['pi'],
    });
    expect(parseAgentMessage({ type: 'launchers' })).toEqual({ type: 'launchers', detected: [], custom: [] });
  });

  it('parses a keyterms message', () => {
    expect(parseAgentMessage({ type: 'keyterms', keyterms: ['Tarfa', 'Claude Code'] })).toEqual({
      type: 'keyterms',
      keyterms: ['Tarfa', 'Claude Code'],
    });
  });

  it('defaults keyterms to [] when an older agent omits them', () => {
    expect(parseAgentMessage({ type: 'keyterms' })).toEqual({ type: 'keyterms', keyterms: [] });
  });

  it('parses a getDictationKeys request', () => {
    expect(parseClientMessage({ type: 'getDictationKeys' })).toEqual({ type: 'getDictationKeys' });
  });

  it('parses a dictationKeys reply, each key optional', () => {
    expect(parseAgentMessage({ type: 'dictationKeys', elevenlabs: 'test-key-1', openrouter: 'test-key-2' })).toEqual({
      type: 'dictationKeys',
      elevenlabs: 'test-key-1',
      openrouter: 'test-key-2',
    });
    expect(parseAgentMessage({ type: 'dictationKeys' })).toEqual({ type: 'dictationKeys' });
  });

  it('parses a setDictationKey request, a null key removing it', () => {
    expect(parseClientMessage({ type: 'setDictationKey', id: 's1', provider: 'openrouter', key: 'test-key' })).toEqual({
      type: 'setDictationKey',
      id: 's1',
      provider: 'openrouter',
      key: 'test-key',
    });
    expect(parseClientMessage({ type: 'setDictationKey', id: 's1', provider: 'elevenlabs', key: null })).toEqual({
      type: 'setDictationKey',
      id: 's1',
      provider: 'elevenlabs',
      key: null,
    });
  });

  it('refuses a setDictationKey for an unknown provider', () => {
    expect(() => parseClientMessage({ type: 'setDictationKey', id: 's1', provider: 'claude', key: 'x' })).toThrow();
  });

  it('parses a dictationKeySet reply, with an error only on a refusal', () => {
    expect(parseAgentMessage({ type: 'dictationKeySet', id: 's1', provider: 'elevenlabs', ok: true })).toEqual({
      type: 'dictationKeySet',
      id: 's1',
      provider: 'elevenlabs',
      ok: true,
    });
    expect(parseAgentMessage({ type: 'dictationKeySet', id: 's1', provider: 'openrouter', ok: false, error: 'a key holds no whitespace' })).toEqual({
      type: 'dictationKeySet',
      id: 's1',
      provider: 'openrouter',
      ok: false,
      error: 'a key holds no whitespace',
    });
  });

  it('drops a malformed key in a dictationKeys reply and keeps the other', () => {
    expect(parseAgentMessage({ type: 'dictationKeys', elevenlabs: 42, openrouter: 'test-key-2' })).toEqual({
      type: 'dictationKeys',
      elevenlabs: undefined,
      openrouter: 'test-key-2',
    });
  });

  it('parses a stats message with a cgroup limit', () => {
    const stats = {
      cpuPercent: 12.5,
      memory: { usedBytes: 17_179_869_184, totalBytes: 31_138_512_896 },
      swapUsedBytes: 9_771_384_832,
      limit: { usedBytes: 16_451_035_136, totalBytes: 18_253_611_008, stallPercent: 0 },
    };
    expect(parseAgentMessage({ type: 'stats', stats })).toEqual({ type: 'stats', stats });
  });

  // A missing optional key is assignable in both directions, so the schema/domain
  // `Equals<>` guard stays green while `z.object()` silently strips the field on the wire.
  // Only a parse proves the headroom inputs survive it (the `agentAddress` gotcha).
  it('keeps the headroom fields on a stats message', () => {
    const stats = {
      cpuPercent: 12.5,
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
    };
    expect(parseAgentMessage({ type: 'stats', stats })).toEqual({ type: 'stats', stats });
  });

  // A pre-headroom agent omits them; the message must still parse so the strip degrades
  // to its old shape rather than the whole message being dropped.
  it('parses a stats message from an agent that predates the headroom fields', () => {
    const stats = {
      cpuPercent: 12.5,
      memory: { usedBytes: 1_000, totalBytes: 4_000 },
      swapUsedBytes: 0,
      limit: { usedBytes: 900, totalBytes: 1_000 },
    };
    expect(parseAgentMessage({ type: 'stats', stats })).toEqual({ type: 'stats', stats });
  });

  it('parses a stats message from an uncapped machine', () => {
    const stats = {
      cpuPercent: 3,
      memory: { usedBytes: 1_000, totalBytes: 4_000 },
      swapUsedBytes: 0,
    };
    expect(parseAgentMessage({ type: 'stats', stats })).toEqual({ type: 'stats', stats });
  });

  it('parses a fileContents message', () => {
    expect(
      parseAgentMessage({ type: 'fileContents', path: '/p/a.txt', data: 'aGk=', truncated: true, binary: false }),
    ).toEqual({ type: 'fileContents', path: '/p/a.txt', data: 'aGk=', truncated: true, binary: false });
  });

  it('defaults fileContents truncated/binary when an older agent omits them', () => {
    expect(parseAgentMessage({ type: 'fileContents', path: '/p/a.txt', data: 'aGk=' })).toEqual({
      type: 'fileContents',
      path: '/p/a.txt',
      data: 'aGk=',
      truncated: false,
      binary: false,
    });
  });

  it('parses a detached message with a known reason', () => {
    const msg = parseAgentMessage({ type: 'detached', workspaceId: 'x', reason: 'opened-elsewhere' });
    expect(msg.type).toBe('detached');
  });

  it('rejects a detached message with an unknown reason', () => {
    expect(() => parseAgentMessage({ type: 'detached', workspaceId: 'x', reason: 'nope' })).toThrow();
  });

  it('parses a pong message', () => {
    expect(parseAgentMessage({ type: 'pong' })).toEqual({ type: 'pong' });
  });

  it('parses a browserSessions message', () => {
    expect(parseAgentMessage({ type: 'browserSessions', sessions: [{ name: 'perch-ab12cd' }] })).toEqual({
      type: 'browserSessions',
      sessions: [{ name: 'perch-ab12cd' }],
    });
  });

  it('defaults browserSessions sessions to [] when omitted', () => {
    expect(parseAgentMessage({ type: 'browserSessions' })).toEqual({ type: 'browserSessions', sessions: [] });
  });
});

describe('setStage', () => {
  it('round-trips', () => {
    const msg = { type: 'setStage', workspaceId: 'w', stage: 'Done' };
    expect(parseClientMessage(msg)).toEqual(msg);
  });
});

describe('workspaceSchema', () => {
  // An older peer still sends the retired statuses; a strict enum would drop its whole message.
  it.each(['idle', 'needs-hands'])('reads the retired status %s as needs-feedback, both ways', (status) => {
    expect(workspaceSchema.parse({ ...sampleWorkspace, status }).status).toBe('needs-feedback');
    expect(parseClientMessage({ type: 'setStatus', workspaceId: 'a', status })).toMatchObject({ status: 'needs-feedback' });
    expect(workspaceSchema.safeParse({ ...sampleWorkspace, status: 'busy' }).success).toBe(false);
  });

  it('keeps stage, stages and waiting on the wire', () => {
    const staged = {
      ...sampleWorkspace,
      stage: { name: 'Waiting', kind: 'waiting' as const, since: 5 },
      stages: [{ name: 'Waiting', kind: 'waiting' as const }],
      waiting: true as const,
    };
    expect(workspaceSchema.parse(staged)).toEqual(staged);
  });

  it('keeps turnEnded on the wire and drops a malformed one', () => {
    const held = { ...sampleWorkspace, turnEnded: true as const };
    expect(workspaceSchema.parse(held)).toEqual(held);
    expect(workspaceSchema.parse({ ...sampleWorkspace, turnEnded: 'x' })).toEqual(sampleWorkspace);
  });

  it('drops a malformed stage or stages without failing the workspace', () => {
    const parsed = workspaceSchema.parse({ ...sampleWorkspace, stage: { name: 3 }, stages: 'x', waiting: false });
    expect(parsed).toEqual(sampleWorkspace);
  });

  it('keeps the project root and its declared color on the wire', () => {
    const colored = { ...sampleWorkspace, project: { root: '/h/w/acme', color: '#1c805a', source: 'project' as const } };
    expect(workspaceSchema.parse(colored)).toEqual(colored);
  });

  it('drops a malformed project without failing the workspace', () => {
    expect(workspaceSchema.parse({ ...sampleWorkspace, project: { root: 3 } })).toEqual(sampleWorkspace);
  });

  it('drops a project color that is not #RRGGBB, keeping the root', () => {
    const parsed = workspaceSchema.parse({ ...sampleWorkspace, project: { root: '/x', color: 'red', source: 'project' } });
    expect(parsed.project).toEqual({ root: '/x', source: 'project' });
  });

  it('rejects an invalid status', () => {
    expect(() => workspaceSchema.parse({ ...sampleWorkspace, status: 'busy' })).toThrow();
  });

  it('rejects a legacy attention/blocked workspace with no status (clean break)', () => {
    const { status: _omit, ...legacy } = sampleWorkspace;
    expect(() => workspaceSchema.parse({ ...legacy, attention: 'needs-feedback', blocked: false })).toThrow();
  });

  it('parses a workspace without github (optional field)', () => {
    expect(workspaceSchema.parse(sampleWorkspace)).toEqual(sampleWorkspace);
    expect(workspaceSchema.parse(sampleWorkspace).github).toBeUndefined();
  });

  it('parses a workspace with a github owner/repo', () => {
    const gh = { ...sampleWorkspace, github: { owner: 'someuser', repo: 'tarfa' } };
    expect(workspaceSchema.parse(gh)).toEqual(gh);
  });

  it('rejects a malformed github field', () => {
    expect(() => workspaceSchema.parse({ ...sampleWorkspace, github: { owner: 'someuser' } })).toThrow();
  });

  it('parses a workspace without urgent (optional field)', () => {
    expect(workspaceSchema.parse(sampleWorkspace).urgent).toBeUndefined();
  });

  it('keeps lead on the wire, and drops a malformed one without losing the workspace', () => {
    expect(workspaceSchema.parse({ ...sampleWorkspace, lead: true }).lead).toBe(true);
    expect(workspaceSchema.parse({ ...sampleWorkspace, lead: 'yes' }).lead).toBeUndefined();
  });

  it('parses setLead and a create that asks for the lead', () => {
    const setLead = { type: 'setLead', workspaceId: 'foo-1', lead: false };
    expect(parseClientMessage(setLead)).toEqual(setLead);
    const create = { type: 'create', projectPath: '/w', command: 'claude', lead: true };
    expect(parseClientMessage(create)).toEqual(create);
  });

  it('parses a workspace with urgent set', () => {
    const urgent = { ...sampleWorkspace, urgent: true };
    expect(workspaceSchema.parse(urgent)).toEqual(urgent);
  });

  it('rejects a non-boolean urgent field', () => {
    expect(() => workspaceSchema.parse({ ...sampleWorkspace, urgent: 'yes' })).toThrow();
  });

  // The compile-time Equals guard cannot catch a field the schema is missing: a type without
  // an optional key stays assignable both ways, so the drift typechecks. Only a parse proves
  // the field survives the wire — zod strips unknown keys, so a schema omission silently
  // deletes an agent-sent field rather than failing anywhere.
  it('parses a workspace with an agent address', () => {
    const addressed = { ...sampleWorkspace, agentAddress: 'perch-be' };
    expect(workspaceSchema.parse(addressed)).toEqual(addressed);
  });

  it('parses a workspace without an agent address (optional field)', () => {
    expect(workspaceSchema.parse(sampleWorkspace).agentAddress).toBeUndefined();
  });

  it('parses a workspace with a box, and drops a malformed one without failing the workspace', () => {
    expect(workspaceSchema.parse({ ...sampleWorkspace, box: 'acme-1' }).box).toBe('acme-1');
    const bad = workspaceSchema.parse({ ...sampleWorkspace, box: 42 });
    expect(bad.box).toBeUndefined();
    expect(bad.id).toBe(sampleWorkspace.id);
  });

  it('rejects a non-string agent address', () => {
    expect(() => workspaceSchema.parse({ ...sampleWorkspace, agentAddress: 42 })).toThrow();
  });

  it('parses a child workspace waiting on its orchestrator', () => {
    const child = { ...sampleWorkspace, parentId: 'perch-a1b2c3', waitingOn: 'parent' as const };
    expect(workspaceSchema.parse(child)).toEqual(child);
  });

  it('keeps the asking flag', () => {
    const asking = { ...sampleWorkspace, asking: true };
    expect(workspaceSchema.parse(asking)).toEqual(asking);
  });

  it('rejects an unknown waitingOn value', () => {
    expect(() => workspaceSchema.parse({ ...sampleWorkspace, waitingOn: 'user' })).toThrow();
  });
});

describe('openUrl', () => {
  it('carries a web page a workspace asked to open', () => {
    const msg = { type: 'openUrl', workspaceId: 'w1', id: '3', url: 'https://claude.ai/code/artifact/x' };
    expect(parseAgentMessage(msg)).toEqual(msg);
  });

  it('is refused by the client parser when the URL is not a plain web page', () => {
    for (const url of ['javascript:alert(1)', 'data:text/html,x', 'https://claude.ai@evil.example/']) {
      expect(() => parseAgentMessage({ type: 'openUrl', workspaceId: 'w1', id: '3', url })).toThrow();
    }
  });

  it('is answered by openUrlDone naming the request', () => {
    expect(parseClientMessage({ type: 'openUrlDone', workspaceId: 'w1', id: '3' })).toEqual({ type: 'openUrlDone', workspaceId: 'w1', id: '3' });
  });
});

describe('ended workspaces', () => {
  const row = { id: 'perch-1', name: 'Fix login', projectPath: '/home/u/workspace/api', endedAt: 5, resumable: true };

  it('names its feature', () => {
    expect(AGENT_FEATURES.endedWorkspaces).toBe('endedWorkspaces');
  });

  it('parses the requests', () => {
    expect(parseClientMessage({ type: 'listEnded' })).toEqual({ type: 'listEnded' });
    expect(parseClientMessage({ type: 'resumeEnded', workspaceId: 'perch-1' })).toEqual({ type: 'resumeEnded', workspaceId: 'perch-1' });
  });

  it('keeps every field of a row through the wire', () => {
    expect(parseAgentMessage({ type: 'ended', workspaces: [{ ...row, extra: 1 }] })).toEqual({ type: 'ended', workspaces: [row] });
  });

  it('reads a reply without rows as empty', () => {
    expect(parseAgentMessage({ type: 'ended' })).toEqual({ type: 'ended', workspaces: [] });
  });
});
