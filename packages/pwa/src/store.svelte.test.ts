import { flushSync } from 'svelte';
import { generateAgentKeys, pairingLink } from '@tarfa/secure-channel';
import { audioMediaType, imageMediaType, pdfMediaType } from '@tarfa/contracts';
import { projectColor } from './core/project-colors';
import { describe, it, expect, vi } from 'vitest';
import { KEY_SAVE_REPLY_MS, TarfaStore, VOICE_REPLY_MS } from './store.svelte';
import { msg, setLanguage } from './i18n.svelte';
import { ConnectionManager } from './core/connection-manager';
import { WorkspaceAggregator } from './core/workspace-aggregator';
import { SettingsStore, type MachineConfig } from './core/settings-store';
import { DEFAULT_PRESETS } from './core/dictation-presets';
import { UnreadableDeviceKeyError } from './core/ports/device-identity';
import { SynthesisError } from './core/ports/text-to-speech';
import type { StoragePort } from './core/ports/storage';
import type { Socket } from './core/ports/socket';
import type { CacheLike } from './core/shared-file';
import { MAX_UPLOAD_BYTES } from './core/upload-limit';

function fakeCache(bytes: Uint8Array, name: string): CacheLike & { deleteCount: () => number } {
  const res = {
    arrayBuffer: async () => {
      const ab = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(ab).set(bytes);
      return ab;
    },
    headers: { get: (k: string) => (k.toLowerCase() === 'x-filename' ? name : null) },
  };
  let present = true;
  let deletes = 0;
  return {
    deleteCount: () => deletes,
    match: async () => (present ? res : undefined),
    delete: async () => ((present = false), (deletes += 1), true),
  };
}

// A tapped pairing link is declined unless a test answers otherwise.
let nextId = 0;
const prompts = { confirm: () => false, alert: () => undefined, newId: () => `id${(nextId += 1)}` };

function memStorage(seed: unknown[] = []): StoragePort {
  const map = new Map<string, string>();
  if (seed.length) map.set('tarfa.machines', JSON.stringify(seed));
  return { read: (k) => map.get(k) ?? null, write: (k, v) => void map.set(k, v), remove: (k) => void map.delete(k) };
}

// The keys a machine's agent hands this phone, as its getDictationKeys reply would.
function machineKeys(store: TarfaStore, machineId: string, keys: { elevenlabs?: string; openrouter?: string }): void {
  store.setAgent(machineId, { features: ['dictationKeys'] });
  store.handleMessage(machineId, { type: 'dictationKeys', ...keys });
}

// A timer the test drives by hand, so grace-period transitions are deterministic.
function manualTimer() {
  const entries: { fn: () => void }[] = [];
  return {
    startTimer: (fn: () => void) => {
      const entry = { fn };
      entries.push(entry);
      return () => {
        const i = entries.indexOf(entry);
        if (i >= 0) entries.splice(i, 1);
      };
    },
    pending: () => entries.length,
    fireAll: () => {
      for (const entry of entries.splice(0)) entry.fn();
    },
  };
}

function build(
  seed: unknown[] = [],
  applyUpdate?: () => void,
  startTimer?: (fn: () => void, ms: number) => () => void,
  log?: { connectionLog: import('./core/connection-log').ConnectionLog; sinceLaunch?: () => number },
  ask: { confirm?: (message: string) => boolean; alert?: (message: string) => void; minAgentVersion?: string } = {},
) {
  const sockets: Record<string, { open: () => void; deliver: (m: unknown) => void; sent: string[] }> = {};
  const aggregator = new WorkspaceAggregator();
  const storage = memStorage(seed);
  const settings = new SettingsStore(storage);
  const socketFactory = (url: string) => {
    let onMessage: (d: string) => void = () => undefined;
    let onOpen: () => void = () => undefined;
    const sent: string[] = [];
    const socket: Socket = {
      send: (d) => sent.push(d),
      close: () => undefined,
      onMessage: (cb) => void (onMessage = cb),
      onOpen: (cb) => void (onOpen = cb),
      onClose: () => undefined,
    };
    sockets[url] = { open: () => onOpen(), deliver: (m) => onMessage(JSON.stringify(m)), sent };
    return socket;
  };
  const manager = new ConnectionManager({
    secureSocketFactory: () => socketFactory,
    aggregator,
    onMessage: (id, m) => store.handleMessage(id, m),
    onStatus: (id, s) => {
      store.statuses[id] = s;
    },
    onAgent: (id, agent) => store.setAgent(id, agent),
    onCredentialsSpent: (id) => store.forgetPairing(id),
    schedule: () => undefined,
  });
  const store = new TarfaStore({ settings, manager, aggregator, applyUpdate, startTimer, origin: 'https://pwa.example', ...prompts, ...log, ...ask });
  return { store, sockets, manager, storage, aggregator };
}

const agentKey = generateAgentKeys().x25519.publicKey;
const mac = { id: 'mac', name: 'Mac', addresses: ['wss://mac'], agentKey };

describe('TarfaStore addresses the agent names', () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const setup = (reachable: string[]) => {
    const built = build([mac]);
    const probed: string[][] = [];
    built.manager.probe = async (config) => (probed.push(config.addresses), reachable.includes(config.addresses[0]!));
    let writes = 0;
    const write = built.storage.write;
    built.storage.write = (k, v) => ((writes += k === 'tarfa.machines' ? 1 : 0), write(k, v));
    built.store.start();
    return { ...built, probed, writes: () => writes };
  };
  const online = (sockets: ReturnType<typeof build>['sockets'], url: string, addresses: string[]) => {
    sockets[url]!.open();
    sockets[url]!.deliver({ type: 'authResult', ok: true, agent: { protocol: 1, features: ['addresses'], addresses } });
  };

  it('adopts an address once it connects through it, and the session that write causes writes nothing', async () => {
    const { store, sockets, probed, writes } = setup(['wss://funnel.example/']);
    online(sockets, 'wss://mac', ['wss://mac', 'wss://funnel.example']);
    await settle();
    expect(probed).toEqual([['wss://funnel.example/']]);
    expect(store.machines[0]!.addresses).toEqual(['wss://mac/', 'wss://funnel.example/']);
    expect(writes()).toBe(1);
    online(sockets, 'wss://mac/', ['wss://mac', 'wss://funnel.example']);
    await settle();
    expect(writes()).toBe(1);
    expect(probed).toHaveLength(1);
  });

  it('keeps an address it cannot reach for the next network change, and writes nothing meanwhile', async () => {
    const reachable: string[] = [];
    const { store, sockets, probed, writes } = setup(reachable);
    online(sockets, 'wss://mac', ['wss://mac', 'wss://tailnet.example']);
    await settle();
    expect(writes()).toBe(0);
    reachable.push('wss://tailnet.example/');
    store.syncAddresses('network');
    await settle();
    expect(probed).toHaveLength(2);
    expect(store.machines[0]!.addresses).toEqual(['wss://mac/', 'wss://tailnet.example/']);
  });

  it('changes nothing for an agent that names no addresses', async () => {
    const { store, sockets, probed } = setup([]);
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true, agent: { protocol: 1 } });
    await settle();
    expect(probed).toEqual([]);
    expect(store.machines).toEqual([mac]);
  });
});

describe('TarfaStore pairing', () => {
  const link = pairingLink('https://pwa.example', {
    urls: ['wss://box.example/abu'],
    agentKey: generateAgentKeys().x25519.publicKey,
    secret: 'S'.repeat(43),
    name: 'dev',
  });

  it('adds the machine from a pasted pairing link once the owner confirms, and goes home to watch it connect', () => {
    const asked: string[] = [];
    const { store } = build(undefined, undefined, undefined, undefined, { confirm: (m) => (asked.push(m), true) });
    store.start();
    store.goSettings();
    expect(store.pairFromLink(`  ${link}\n`)).toEqual({ name: 'dev' });
    expect(asked).toEqual([expect.stringContaining('box.example')]);
    expect(store.machines).toEqual([expect.objectContaining({ name: 'dev', addresses: ['wss://box.example/abu'], pairing: 'S'.repeat(43) })]);
    expect(store.view).toBe('list');
  });

  // A pasted code is as foreign as a link: the owner is asked the same question first.
  it('adds nothing when the owner declines a pasted code', () => {
    const { store } = build();
    store.start();
    expect(store.pairFromLink(link)).toEqual({ declined: true });
    expect(store.machines).toEqual([]);
  });

  describe('a link for an entry that connects with its key alone', () => {
    const linkKey = generateAgentKeys().x25519.publicKey;
    const paired = { id: 'dev', name: 'my dev', addresses: ['wss://box.example/abu'], agentKey: linkKey };
    const linkTo = (urls: string[]) => pairingLink('https://pwa.example', { urls, agentKey: linkKey, secret: 'S'.repeat(43), name: 'dev' });
    const setup = (connected: boolean, seed: Record<string, unknown> = paired) => {
      const alerts: string[] = [];
      const built = build([seed], undefined, undefined, undefined, { confirm: () => true, alert: (m) => void alerts.push(m) });
      const probed: string[][] = [];
      built.manager.probe = async (config) => (probed.push(config.addresses), connected);
      built.store.start();
      return { ...built, alerts, probed };
    };
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    it('keeps the entry and says so when the link does not connect', async () => {
      const { store, alerts, probed } = setup(false);
      store.pairFromLink(linkTo(['wss://old.example/']));
      await settle();
      expect(probed).toEqual([['wss://old.example/']]);
      expect(store.machines).toEqual([paired]);
      expect(alerts).toEqual([expect.stringContaining('Could not connect to my dev')]);
    });

    it('takes the addresses of a link that connects, without its secret', async () => {
      const { store, alerts } = setup(true);
      store.pairFromLink(linkTo(['wss://new.example/']));
      await settle();
      expect(store.machines).toEqual([{ ...paired, addresses: ['wss://new.example/'], enabled: true }]);
      expect(store.machines[0]!.pairing).toBeUndefined();
      expect(alerts).toEqual([]);
    });

    it('says nothing when a link naming its own addresses does not connect', async () => {
      const { store, alerts, probed } = setup(false);
      store.pairFromLink(linkTo(['wss://box.example/abu']));
      await settle();
      expect(probed).toHaveLength(1);
      expect(store.machines).toEqual([paired]);
      expect(alerts).toEqual([]);
    });

    // Applying an entry reconnects it: a link that proves what the entry already holds writes nothing.
    it('writes nothing when a link naming its own addresses connects', async () => {
      const { store, storage } = setup(true);
      const before = storage.read('tarfa.machines');
      store.pairFromLink(linkTo(['wss://box.example/abu']));
      await settle();
      expect(storage.read('tarfa.machines')).toBe(before);
    });

    it('switches a disabled entry back on once its link connects', async () => {
      const { store } = setup(true, { ...paired, enabled: false });
      store.pairFromLink(linkTo(['wss://box.example/abu']));
      await settle();
      expect(store.machines).toEqual([expect.objectContaining({ id: 'dev', enabled: true })]);
    });
  });

  it("forgets a hand-added entry's token once the agent says its device key is enrolled", () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true, credential: 'token', enrolled: true });
    expect(store.machines).toEqual([expect.objectContaining({ id: 'mac' })]);
  });

  it('refuses a pairing link made for another Tarfa, and stores nothing', () => {
    const { store } = build();
    store.start();
    const foreign = link.replace('https://pwa.example', 'https://elsewhere.example');
    expect(store.pairFromLink(foreign)).toEqual({ error: expect.stringContaining('elsewhere.example') });
    expect(store.machines).toEqual([]);
  });

  it('refuses anything that is not a pairing link, and stores nothing', () => {
    const { store } = build();
    store.start();
    expect(store.pairFromLink('https://pwa.example/#pair?u=wss://x/acct')).toEqual({ error: expect.stringMatching(/not a Tarfa pairing code/) });
    expect(store.machines).toEqual([]);
  });

  it('handles a pairing link tapped inside the app in place: asks, then adds the machine', () => {
    const asked: string[] = [];
    const { store } = build([], undefined, undefined, undefined, { confirm: (m) => (asked.push(m), true) });
    store.start();
    expect(store.openPairingLink(link)).toBe(true);
    expect(asked).toEqual([expect.stringContaining('Pair with dev through box.example?')]);
    expect(store.machines).toEqual([expect.objectContaining({ name: 'dev', pairing: 'S'.repeat(43) })]);
  });

  it('adds nothing from a tapped pairing link the owner declines', () => {
    const { store } = build([], undefined, undefined, undefined, { confirm: () => false });
    store.start();
    expect(store.openPairingLink(link)).toBe(true);
    expect(store.machines).toEqual([]);
  });

  it('holds a pairing link opened outside the installed app, and pairs here only when asked', () => {
    const asked: string[] = [];
    const { store } = build([], undefined, undefined, undefined, { confirm: (m) => (asked.push(m), true) });
    store.start();
    store.holdForInstall(link);
    expect(store.installFirst).toEqual({ name: 'dev', link });
    expect(store.machines).toEqual([]);
    store.pairInBrowser();
    expect(asked).toEqual([expect.stringContaining('Pair with dev')]);
    expect(store.machines).toEqual([expect.objectContaining({ name: 'dev', pairing: 'S'.repeat(43) })]);
    expect(store.installFirst).toBeNull();
  });

  it('holds nothing for a link that is not a pairing link', () => {
    const { store } = build();
    store.holdForInstall('https://pwa.example/');
    expect(store.installFirst).toBeNull();
  });

  it('leaves any other link to the browser', () => {
    const { store } = build([], undefined, undefined, undefined, { confirm: () => true });
    expect(store.openPairingLink('https://example.com/#pair')).toBe(false);
    expect(store.openPairingLink('https://example.com/docs')).toBe(false);
  });

  it('says why a tapped pairing link was refused', () => {
    const alerts: string[] = [];
    const other = { id: 'x', name: 'dev', addresses: ['wss://box.example/abu'], agentKey: generateAgentKeys().x25519.publicKey };
    const { store } = build([other], undefined, undefined, undefined, { confirm: () => true, alert: (m) => alerts.push(m) });
    store.start();
    expect(store.openPairingLink(link)).toBe(true);
    expect(alerts).toEqual([expect.stringContaining('names another key')]);
  });

  // A pairing link opened in another page context of the app (a new window, the in-app
  // browser) writes the entry there; this one picks it up without a reload.
  it('picks up machine entries another page context wrote, and only reconnects when they changed', () => {
    const { store, storage } = build([mac]);
    store.start();
    const before = store.machines;
    store.refreshMachines();
    expect(store.machines).toBe(before);
    const added = { id: 'dev', name: 'dev', addresses: ['wss://box.example/abu'], agentKey: generateAgentKeys().x25519.publicKey };
    storage.write('tarfa.machines', JSON.stringify([mac, added]));
    store.refreshMachines();
    expect(store.machines.map((m) => m.id)).toEqual(['mac', 'dev']);
  });

  it('forgets the pairing secret once the machine says the key is enrolled', () => {
    const { store, sockets } = build(undefined, undefined, undefined, undefined, { confirm: () => true });
    store.start();
    store.pairFromLink(link);
    sockets['wss://box.example/abu']!.open();
    sockets['wss://box.example/abu']!.deliver({ type: 'authResult', ok: true, credential: 'pairing', enrolled: true });
    expect(store.machines[0]!.pairing).toBeUndefined();
    expect(JSON.stringify(store.machines)).not.toContain('S'.repeat(43));
  });

  // The agent could not write the enrolment: the code is still the phone's way in.
  it('keeps the pairing secret when the machine says the key is not enrolled', () => {
    const { store, sockets } = build(undefined, undefined, undefined, undefined, { confirm: () => true });
    store.start();
    store.pairFromLink(link);
    sockets['wss://box.example/abu']!.open();
    sockets['wss://box.example/abu']!.deliver({ type: 'authResult', ok: true, credential: 'pairing', enrolled: false });
    expect(store.machines[0]!.pairing).toBe('S'.repeat(43));
  });
});

describe('TarfaStore', () => {
  it('starts, connects machines, and reflects pushed workspaces', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    sockets['wss://mac']!.deliver({
      type: 'workspaces',
      workspaces: [
        { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' },
      ],
    });
    expect(store.workspaces.map((w) => w.id)).toEqual(['perch-a']);
  });

  it('opens the next workspace that may need you, skipping folders the list hides', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    const w = (id: string, projectPath: string, status: string) =>
      ({ machineId: 'mac', id, name: id, projectPath, command: 'claude', createdAt: 0, lastActivityAt: 0, status });
    sockets['wss://mac']!.deliver({
      type: 'workspaces',
      workspaces: [w('a', '/a', 'needs-feedback'), w('hidden', '/h', 'needs-feedback'), w('b', '/a', 'needs-feedback'), w('busy', '/a', 'working')],
    });
    store.setFolderFilterMode('hide');
    store.setFolderHidden(['/h']);
    expect(store.nextWorkspace).toBeNull();
    store.open(store.workspaces.find((ws) => ws.id === 'a')!);
    store.openNext();
    expect(store.active?.id).toBe('b');
    expect(store.view).toBe('terminal');
    store.openNext();
    expect(store.active?.id).toBe('a');
  });

  it('walks Next project by project once the list is grouped', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    const w = (id: string, projectPath: string, status: string) =>
      ({ machineId: 'mac', id, name: id, projectPath, command: 'claude', createdAt: 0, lastActivityAt: 0, status });
    sockets['wss://mac']!.deliver({
      type: 'workspaces',
      workspaces: [w('a1', '/a', 'needs-feedback'), w('b1', '/b', 'needs-feedback'), w('a2', '/a', 'needs-feedback')],
    });
    store.open(store.workspaces.find((ws) => ws.id === 'a1')!);
    expect(store.nextWorkspace?.id).toBe('b1');
    store.setGroupByProject(true);
    expect(store.nextWorkspace?.id).toBe('a2');
  });

  it('navigates and routes terminal output to the sink', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    const ws = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
    let out = '';
    store.onOutput = (d) => (out += d);
    store.open(ws);
    expect(store.view).toBe('terminal');
    // Output carries the pty's UTF-8 bytes; non-ASCII (box-drawing, accents) must decode
    // intact, not become mojibake (the bug was atob's latin1 decode).
    store.handleMessage('mac', { type: 'output', workspaceId: 'perch-a', data: Buffer.from('hi─é', 'utf8').toString('base64') });
    expect(out).toBe('hi─é');
  });

  it('sendPutFile sends a base64 putFile for the active workspace', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    const ws = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
    store.open(ws);
    store.sendPutFile('pasted-image.png', new Uint8Array([1, 2, 3]));
    const sent = sockets['wss://mac']!.sent.map((s) => JSON.parse(s));
    expect(sent).toContainEqual({
      type: 'putFile',
      workspaceId: 'perch-a',
      name: 'pasted-image.png',
      data: btoa(String.fromCharCode(1, 2, 3)),
    });
  });

  // The cap exists because putFile base64s the whole file over the terminal WebSocket.
  // Rejecting here rather than at each call site covers paste, the picker and the share
  // target at once, since all three funnel through sendPutFile.
  it('sendPutFile refuses an oversized file without touching the socket', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    const ws = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
    store.open(ws);
    const before = sockets['wss://mac']!.sent.length;
    store.sendPutFile('huge.zip', new Uint8Array(MAX_UPLOAD_BYTES + 1));
    expect(sockets['wss://mac']!.sent.length).toBe(before);
    expect(store.actionError).toBe('File is too large to attach (20 MB max)');
  });

  // The buffer only reports the limit's size: encoding a real 20 MB one takes seconds on a loaded
  // machine, which is the next test's concern at a size that stays cheap.
  it('sendPutFile accepts a non-image file at the size limit', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    const ws = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
    store.open(ws);
    const atLimit = Object.defineProperty(new Uint8Array([1, 2, 3]), 'byteLength', { value: MAX_UPLOAD_BYTES });
    expect(store.sendPutFile('archive.zip', atLimit)).toBe(true);
    const sent = sockets['wss://mac']!.sent.map((s) => JSON.parse(s));
    expect(sent.find((m) => m.type === 'putFile')).toEqual({ type: 'putFile', workspaceId: 'perch-a', name: 'archive.zip', data: btoa(String.fromCharCode(1, 2, 3)) });
    expect(store.actionError).toBeNull();
  });

  // Large enough that `String.fromCharCode(...bytes)` overflows the stack, which would break every
  // big attachment while the small payloads above still pass.
  it('sendPutFile encodes a file too large to spread into a call', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    const ws = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
    store.open(ws);
    const size = 1024 * 1024;
    expect(store.sendPutFile('archive.zip', new Uint8Array(size))).toBe(true);
    const sent = sockets['wss://mac']!.sent.map((s) => JSON.parse(s));
    expect(sent.find((m) => m.type === 'putFile').data).toHaveLength(4 * Math.ceil(size / 3));
  });

  describe('voiceLink', () => {
    function opened() {
      const built = build([mac]);
      built.store.start();
      built.sockets['wss://mac']!.open();
      built.sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
      built.sockets['wss://mac']!.deliver({ type: 'workspaces', workspaces: [], claudeVoice: true });
      built.store.open({ machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const });
      return built;
    }
    const sentVoice = (sockets: ReturnType<typeof opened>['sockets']) =>
      sockets['wss://mac']!.sent.map((s) => JSON.parse(s)).filter((m: { type: string }) => m.type.startsWith('voice'));

    it('streams start, chunks and end, and resolves once the agent is done, restarting the input field', async () => {
      const { store, sockets } = opened();
      let injected = 0;
      store.onInjectedInput = () => injected++;
      store.voiceLink.begin();
      store.voiceLink.chunk(new Uint8Array([1, 2, 3]));
      const done = store.voiceLink.finish();
      const [start, ...rest] = sentVoice(sockets);
      const id = start.id as string;
      expect(start).toEqual({ type: 'voiceStart', workspaceId: 'perch-a', id });
      expect(rest).toEqual([
        { type: 'voiceChunk', id, data: btoa(String.fromCharCode(1, 2, 3)) },
        { type: 'voiceEnd', id },
      ]);
      store.handleMessage('mac', { type: 'voiceDone', id: 'some-older-one', ok: true });
      expect(injected).toBe(0);
      store.handleMessage('mac', { type: 'voiceDone', id, ok: true });
      await expect(done).resolves.toBeUndefined();
      expect(injected).toBe(1);
    });

    it('needs an open workspace', () => {
      const { store } = build([mac]);
      expect(() => store.voiceLink.begin()).toThrow('Open a workspace first');
    });

    it('cancel tells the agent to throw the dictation away and stops streaming, ignoring its late reply', () => {
      const { store, sockets } = opened();
      let injected = 0;
      store.onInjectedInput = () => injected++;
      store.voiceLink.begin();
      const id = sentVoice(sockets)[0].id as string;
      store.voiceLink.cancel();
      store.voiceLink.chunk(new Uint8Array([1]));
      expect(sentVoice(sockets).slice(1)).toEqual([{ type: 'voiceCancel', id }]);
      expect(injected).toBe(1);
      store.handleMessage('mac', { type: 'voiceDone', id, ok: false, error: 'Cancelled' });
      expect(store.dictationError).toBeNull();
    });

    it('tells the user when the agent could not cancel, and stays quiet when it did', () => {
      const { store, sockets } = opened();
      store.voiceLink.begin();
      const id = sentVoice(sockets)[0].id as string;
      store.voiceLink.cancel();
      store.handleMessage('mac', { type: 'voiceDone', id, ok: true });
      expect(store.actionError).toBeNull();
      store.voiceLink.begin();
      const second = sentVoice(sockets).at(-1).id as string;
      store.voiceLink.cancel();
      store.handleMessage('mac', { type: 'voiceDone', id: second, ok: false, error: 'Dictation not cancelled: Claude was not listening' });
      expect(store.actionError).toBe('Dictation not cancelled: Claude was not listening');
    });

    it('withdraws the Cancel offer as soon as a Claude voice dictation starts on an agent without it', () => {
      const { store } = opened();
      const seen: boolean[] = [];
      const stop = $effect.root(() => {
        $effect(() => void seen.push(store.voiceCancellable));
      });
      flushSync();
      store.voiceLink.begin();
      flushSync();
      stop();
      expect(seen).toEqual([true, false]);
    });

    it('offers cancel for a Claude voice dictation only when the agent takes one', () => {
      const { store, sockets } = opened();
      store.voiceLink.begin();
      expect(store.voiceCancellable).toBe(false);
      sockets['wss://mac']!.deliver({ type: 'authResult', ok: true, agent: { protocol: 1, features: ['voiceCancel'] } });
      expect(store.voiceCancellable).toBe(true);
      store.voiceLink.cancel();
      expect(store.voiceCancellable).toBe(true);
    });

    it('rejects with the agent’s reason, even one that came before the end, and stops sending', async () => {
      const { store, sockets } = opened();
      store.voiceLink.begin();
      const id = sentVoice(sockets)[0].id as string;
      store.handleMessage('mac', { type: 'voiceDone', id, ok: false, error: 'Voice is off' });
      store.voiceLink.chunk(new Uint8Array([1]));
      await expect(store.voiceLink.finish()).rejects.toThrow('Voice is off');
      expect(sentVoice(sockets)).toHaveLength(1);
    });

    it('gives up on an agent that never answers, and starts the input field over', async () => {
      vi.useFakeTimers();
      try {
        const { store } = opened();
        let injected = 0;
        store.onInjectedInput = () => injected++;
        store.voiceLink.begin();
        const caught = store.voiceLink.finish().catch((e: Error) => e);
        await vi.advanceTimersByTimeAsync(VOICE_REPLY_MS - 1);
        expect(injected).toBe(0);
        await vi.advanceTimersByTimeAsync(1);
        expect(String(await caught)).toMatch(/does not support Claude voice/);
        expect(injected).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('fails a dictation whose machine drops', async () => {
      const { store } = opened();
      store.voiceLink.begin();
      store.setStatus('mac', 'offline');
      await expect(store.voiceLink.finish()).rejects.toThrow('connection dropped');
    });

    it('offers Claude voice only in a workspace running Claude Code', () => {
      const { store } = opened();
      expect(store.presetKeys.claude).toBe('ok');
      store.open({ machineId: 'mac', id: 'perch-c', name: 'c', projectPath: '/c', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const, asking: true });
      expect(store.presetKeys.claude).toBe('asking');
      store.open({ machineId: 'mac', id: 'perch-b', name: 'b', projectPath: '/b', command: 'codex --no-daemon', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const });
      expect(store.presetKeys.claude).toBe('not-claude');
    });

    it('dictates with Claude voice by default where it works, else with Scribe v3', () => {
      const { store, sockets } = opened();
      machineKeys(store, 'mac', { elevenlabs: 'sk-el' });
      expect(store.currentPreset.id).toBe('claude');
      sockets['wss://mac']!.deliver({ type: 'workspaces', workspaces: [], claudeVoice: false });
      expect(store.currentPreset.id).toBe('scribe-v3');
    });

    it('shows Claude voice in use outside a workspace only when some machine can run it', () => {
      const { store, sockets } = opened();
      machineKeys(store, 'mac', { elevenlabs: 'sk-el' });
      store.back();
      expect(store.active).toBeNull();
      expect(store.currentPreset.id).toBe('claude');
      sockets['wss://mac']!.deliver({ type: 'workspaces', workspaces: [], claudeVoice: false });
      expect(store.currentPreset.id).toBe('scribe-v3');
    });

    it('offers Claude voice only on a machine whose agent says it works there', () => {
      const { store, sockets } = opened();
      sockets['wss://mac']!.deliver({ type: 'workspaces', workspaces: [], claudeVoice: false });
      expect(store.presetKeys.claude).toBe('unavailable');
      sockets['wss://mac']!.deliver({ type: 'workspaces', workspaces: [] });
      expect(store.presetKeys.claude).toBe('unavailable');
      sockets['wss://mac']!.deliver({ type: 'workspaces', workspaces: [], claudeVoice: true });
      expect(store.presetKeys.claude).toBe('ok');
    });

    it('supersedes an older dictation', async () => {
      const { store } = opened();
      store.voiceLink.begin();
      const first = store.voiceLink.finish();
      store.voiceLink.begin();
      await expect(first).rejects.toThrow('Superseded');
    });
  });

  it('fileStored types the stored path into the terminal as input', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    const ws = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
    store.open(ws);
    store.handleMessage('mac', { type: 'fileStored', workspaceId: 'perch-a', path: '.tmp/files/pasted-image.png' });
    const sent = sockets['wss://mac']!.sent.map((s) => JSON.parse(s));
    expect(sent).toContainEqual({
      type: 'input',
      workspaceId: 'perch-a',
      data: btoa(String.fromCharCode(...new TextEncoder().encode('.tmp/files/pasted-image.png'))),
    });
  });

  describe('openUrl', () => {
    const wsA = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
    function viewing() {
      const { store, sockets } = build([mac]);
      store.start();
      sockets['wss://mac']!.open();
      sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
      store.open(wsA);
      const sent = () => sockets['wss://mac']!.sent.map((s) => JSON.parse(s) as { type: string });
      return { store, sent };
    }

    it('holds the page the workspace on screen asked to open', () => {
      const { store } = viewing();
      store.handleMessage('mac', { type: 'openUrl', workspaceId: 'perch-b', id: '1', url: 'https://b.example/' });
      expect(store.openRequest).toBeNull();
      store.handleMessage('mac', { type: 'openUrl', workspaceId: 'perch-a', id: '2', url: 'https://a.example/' });
      expect(store.openRequest).toEqual({ machineId: 'mac', workspaceId: 'perch-a', id: '2', url: 'https://a.example/' });
    });

    it('answers the agent and clears the card', () => {
      const { store, sent } = viewing();
      store.handleMessage('mac', { type: 'openUrl', workspaceId: 'perch-a', id: '2', url: 'https://a.example/' });
      store.answerOpenRequest('2');
      expect(store.openRequest).toBeNull();
      expect(sent()).toContainEqual({ type: 'openUrlDone', workspaceId: 'perch-a', id: '2' });
    });

    it('does not let an answer to an older page clear a newer one', () => {
      const { store, sent } = viewing();
      store.handleMessage('mac', { type: 'openUrl', workspaceId: 'perch-a', id: '2', url: 'https://a.example/' });
      store.handleMessage('mac', { type: 'openUrl', workspaceId: 'perch-a', id: '3', url: 'https://c.example/' });
      store.answerOpenRequest('2');
      expect(store.openRequest?.id).toBe('3');
      expect(sent().filter((m) => m.type === 'openUrlDone')).toEqual([]);
    });

    it('drops the card when the workspace is opened on another device, which gets it instead', () => {
      const { store, sent } = viewing();
      store.handleMessage('mac', { type: 'openUrl', workspaceId: 'perch-a', id: '2', url: 'https://a.example/' });
      store.handleMessage('mac', { type: 'detached', workspaceId: 'perch-a', reason: 'opened-elsewhere' });
      expect(store.openRequest).toBeNull();
      expect(sent().filter((m) => m.type === 'openUrlDone')).toEqual([]);
    });

    it('drops the card on leaving the workspace; the agent shows it again on the next attach', () => {
      const { store, sent } = viewing();
      store.handleMessage('mac', { type: 'openUrl', workspaceId: 'perch-a', id: '2', url: 'https://a.example/' });
      store.back();
      expect(store.openRequest).toBeNull();
      expect(sent().filter((m) => m.type === 'openUrlDone')).toEqual([]);
    });
  });

  it('fileStored tells the view before typing the path', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    const ws = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
    store.open(ws);
    const order: string[] = [];
    store.onInjectedInput = () => order.push(`injected after ${sockets['wss://mac']!.sent.length} sends`);
    const before = sockets['wss://mac']!.sent.length;
    store.handleMessage('mac', { type: 'fileStored', workspaceId: 'perch-a', path: 'x.png' });
    expect(order).toEqual([`injected after ${before} sends`]);
    expect(sockets['wss://mac']!.sent.length).toBe(before + 1);
  });

  it('loadSharedFile stashes a shared image as pending without sending OR deleting it', async () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    const c = fakeCache(new Uint8Array([7, 8]), 'shot.png');
    await store.loadSharedFile(c);
    expect(store.pendingSharedFile).toEqual({ name: 'shot.png', bytes: new Uint8Array([7, 8]) });
    expect(sockets['wss://mac']!.sent.map((s) => JSON.parse(s)).some((m) => m.type === 'putFile')).toBe(false);
    // Non-destructive read: the cache entry survives until the image is actually attached, so a
    // re-open before attaching still surfaces it (and two boots can't race to delete it).
    expect(c.deleteCount()).toBe(0);
  });

  const sharedWs = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
  const putFiles = (socket: { sent: string[] }) => socket.sent.map((s) => JSON.parse(s)).filter((m) => m.type === 'putFile');

  // A page that hides its referrer can still POST a file to the share target, so a shared file is
  // only ever sent on the user's tap, never because a workspace was opened or came online.
  it('does not send a shared file when a workspace is opened or its machine comes online', async () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    store.statuses['mac'] = 'offline';
    const c = fakeCache(new Uint8Array([1, 2, 3]), 'shot.png');
    await store.loadSharedFile(c);
    store.open(sharedWs);
    store.setStatus('mac', 'online');
    expect(putFiles(sockets['wss://mac']!)).toEqual([]);
    expect(store.pendingSharedFile).not.toBeNull();
    expect(c.deleteCount()).toBe(0);
  });

  it('attaches the shared file to the open workspace on attachSharedFile, then drops the cache entry', async () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    store.statuses['mac'] = 'online';
    const c = fakeCache(new Uint8Array([1, 2, 3]), 'shot.png');
    await store.loadSharedFile(c);
    store.open(sharedWs);
    store.attachSharedFile();
    expect(putFiles(sockets['wss://mac']!)).toEqual([{ type: 'putFile', workspaceId: 'perch-a', name: 'shot.png', data: btoa(String.fromCharCode(1, 2, 3)) }]);
    expect(store.pendingSharedFile).toBeNull();
    expect(c.deleteCount()).toBe(1);
  });

  it('keeps the shared file when attachSharedFile runs while the machine is offline', async () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    store.statuses['mac'] = 'offline';
    const c = fakeCache(new Uint8Array([5]), 'shot.png');
    await store.loadSharedFile(c);
    store.open(sharedWs);
    store.attachSharedFile();
    expect(putFiles(sockets['wss://mac']!)).toEqual([]);
    expect(store.pendingSharedFile).not.toBeNull();
    expect(c.deleteCount()).toBe(0);
  });

  it('discards the shared file without sending it', async () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    store.statuses['mac'] = 'online';
    const c = fakeCache(new Uint8Array([5]), 'shot.png');
    await store.loadSharedFile(c);
    store.open(sharedWs);
    store.discardSharedFile();
    expect(putFiles(sockets['wss://mac']!)).toEqual([]);
    expect(store.pendingSharedFile).toBeNull();
    expect(c.deleteCount()).toBe(1);
  });

  // The cache entry is the only copy of a shared file, so a refused send must not consume it:
  // clearing on a no-op send would destroy the bytes and leave the user nothing to retry with.
  it('keeps an oversized shared file (and its cache entry) when the attach is refused', async () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    store.statuses['mac'] = 'online';
    const c = fakeCache(new Uint8Array(MAX_UPLOAD_BYTES + 1), 'huge.zip');
    await store.loadSharedFile(c);
    store.open(sharedWs);
    store.attachSharedFile();
    expect(putFiles(sockets['wss://mac']!)).toEqual([]);
    expect(store.actionError).toBe('File is too large to attach (20 MB max)');
    expect(store.pendingSharedFile).not.toBeNull();
    expect(c.deleteCount()).toBe(0);
  });

  it('loadSharedFile is a no-op when there is no cache', async () => {
    const { store } = build([mac]);
    store.start();
    await store.loadSharedFile(null);
    expect(store.pendingSharedFile).toBeNull();
  });

  it('marks the terminal moved on detached opened-elsewhere', () => {
    const { store } = build([mac]);
    store.start();
    const ws = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
    store.open(ws);
    store.handleMessage('mac', { type: 'detached', workspaceId: 'perch-a', reason: 'opened-elsewhere' });
    expect(store.terminalState).toBe('moved');
  });

  it('takeOver flips back to live and re-attaches to reclaim the workspace', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    const ws = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
    store.open(ws);
    store.handleMessage('mac', { type: 'detached', workspaceId: 'perch-a', reason: 'opened-elsewhere' });
    expect(store.terminalState).toBe('moved');

    store.takeOver(80, 24);
    expect(store.terminalState).toBe('live');
    const attach = sockets['wss://mac']!.sent.map((s) => JSON.parse(s)).find((m) => m.type === 'attach');
    expect(attach).toMatchObject({ type: 'attach', workspaceId: 'perch-a', cols: 80, rows: 24 });
  });

  describe('agent version skew', () => {
    function online(version: string | undefined, minAgentVersion: string) {
      const { store, sockets } = build([mac], undefined, undefined, undefined, { minAgentVersion });
      store.start();
      sockets['wss://mac']!.open();
      sockets['wss://mac']!.deliver({ type: 'authResult', ok: true, agent: { protocol: 1, ...(version ? { version } : {}) } });
      return store;
    }

    it('flags an agent that reports no version when the minimum is above 0.0.0', () => {
      expect(online(undefined, '0.1.0').agentTooOld['mac']).toBe(true);
    });

    it('flags an older agent and keeps the connection open', () => {
      const store = online('0.0.9', '0.1.0');
      expect(store.agentTooOld['mac']).toBe(true);
      expect(store.statuses['mac']).toBe('online');
    });

    it('does not flag an agent at or above the minimum, or anyone at the shipped minimum', () => {
      expect(online('0.1.0', '0.1.0').agentTooOld['mac']).toBe(false);
      expect(online(undefined, '0.0.0').agentTooOld['mac']).toBe(false);
    });

    it('clears the notice when the machine goes offline', () => {
      const store = online('0.0.1', '0.1.0');
      store.setStatus('mac', 'offline');
      expect(store.agentTooOld['mac']).toBe(false);
    });
  });

  it('records a connection error and clears it on online', () => {
    const { store } = build([mac]);
    store.setStatus('mac', 'offline');
    store.setConnectionError('mac', { message: 'connection failed (likely network error — machine unreachable)', code: 1006, at: 1000 });
    expect(store.lastConnectionError['mac']?.code).toBe(1006);
    store.setStatus('mac', 'online');
    expect(store.lastConnectionError['mac']).toBeUndefined();
  });

  it('updateMachine persists new url/token and reconnects via the manager', () => {
    const { store, sockets } = build([mac]);
    store.start();
    store.updateMachine('mac', { addresses: ['wss://mac-new'] });
    expect(store.machines).toEqual([{ ...mac, addresses: ['wss://mac-new'] }]);
    // setMachines reconnects with the new url → a socket for it now exists.
    expect(sockets['wss://mac-new']).toBeDefined();
  });

  it('updateMachine keeps the existing token when omitted', () => {
    const { store } = build([mac]);
    store.start();
    store.updateMachine('mac', { addresses: ['wss://mac-new'] });
    expect(store.machines[0]).toEqual({ ...mac, addresses: ['wss://mac-new'] });
  });

  it('opens an existing workspace without auto-focusing the terminal', () => {
    const { store } = build([mac]);
    store.start();
    const ws = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
    store.open(ws);
    expect(store.view).toBe('terminal');
    expect(store.autoFocus).toBe(false);
  });

  it('auto-opens the just-created workspace with the keyboard focused', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    // An existing workspace at the same path must NOT be mistaken for the new one.
    sockets['wss://mac']!.deliver({
      type: 'workspaces',
      workspaces: [
        { machineId: 'mac', id: 'perch-old', name: 'old', projectPath: '/p', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' },
      ],
    });
    store.requestCreate('mac', '/p', 'claude');
    expect(store.view).toBe('list');
    sockets['wss://mac']!.deliver({
      type: 'workspaces',
      workspaces: [
        { machineId: 'mac', id: 'perch-old', name: 'old', projectPath: '/p', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' },
        { machineId: 'mac', id: 'perch-new', name: 'new', projectPath: '/p', command: 'claude', createdAt: 1, lastActivityAt: 1, status: 'needs-feedback' },
      ],
    });
    expect(store.view).toBe('terminal');
    expect(store.active?.id).toBe('perch-new');
    expect(store.autoFocus).toBe(true);
  });

  it('opens the created workspace when another machine already has a workspace with its id', () => {
    const other = { ...mac, id: 'mini', name: 'Mini', addresses: ['wss://mini'] };
    const { store, sockets } = build([mac, other]);
    store.start();
    for (const url of ['wss://mac', 'wss://mini']) {
      sockets[url]!.open();
      sockets[url]!.deliver({ type: 'authResult', ok: true });
    }
    sockets['wss://mini']!.deliver({
      type: 'workspaces',
      workspaces: [
        { machineId: 'mini', id: 'perch-1', name: 'p', projectPath: '/p', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' },
      ],
    });
    store.goCreate();
    store.requestCreate('mac', '/p', 'claude');
    sockets['wss://mac']!.deliver({
      type: 'workspaces',
      workspaces: [
        { machineId: 'mac', id: 'perch-1', name: 'p', projectPath: '/p', command: 'claude', createdAt: 1, lastActivityAt: 1, status: 'needs-feedback' },
      ],
    });
    expect(store.view).toBe('terminal');
    expect(store.active?.machineId).toBe('mac');
  });

  it('ignores another machine closing or streaming a workspace with the open id', () => {
    const other = { ...mac, id: 'mini', name: 'Mini', addresses: ['wss://mini'] };
    const { store, sockets } = build([mac, other]);
    store.start();
    for (const url of ['wss://mac', 'wss://mini']) {
      sockets[url]!.open();
      sockets[url]!.deliver({ type: 'authResult', ok: true });
    }
    const output: string[] = [];
    store.onOutput = (bytes) => output.push(bytes);
    store.open({ machineId: 'mac', id: 'perch-1', name: 'p', projectPath: '/p', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' });
    sockets['wss://mini']!.deliver({ type: 'output', workspaceId: 'perch-1', data: btoa('x') });
    sockets['wss://mini']!.deliver({ type: 'closed', workspaceId: 'perch-1' });
    expect(output).toEqual([]);
    expect(store.view).toBe('terminal');
    expect(store.active?.machineId).toBe('mac');
  });

  it('stays on the create form and surfaces a create error, clearing the pending create', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    store.goCreate();
    store.requestCreate('mac', '/home/u/nope', 'claude');
    expect(store.view).toBe('create');
    sockets['wss://mac']!.deliver({
      type: 'error',
      code: 'internal',
      message: 'directory does not exist: /home/u/nope',
    });
    expect(store.createError).toBe('directory does not exist: /home/u/nope');
    expect(store.view).toBe('create');
    // A fresh attempt clears the stale error.
    store.requestCreate('mac', '/home/u/exists', 'claude');
    expect(store.createError).toBeNull();
  });

  it('cancelCreate returns to the workspace you came from, still attached', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    const ws = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
    store.open(ws);
    store.goCreate();
    expect(store.view).toBe('create');
    store.cancelCreate();
    expect(store.view).toBe('terminal');
    expect(store.active?.id).toBe('perch-a');
    // Backing out of the form must not tear down the attachment — the agent keeps
    // one attachment per connection and the terminal simply remounts.
    const sent = sockets['wss://mac']!.sent.map((s) => JSON.parse(s));
    expect(sent).not.toContainEqual({ type: 'detach', workspaceId: 'perch-a' });
  });

  it('cancelCreate goes home when the form was opened from the list', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    store.goCreate();
    store.cancelCreate();
    expect(store.view).toBe('list');
    expect(store.active).toBeNull();
  });

  // The form sends the path as typed; the agent stores it resolved.
  for (const typed of ['/home/u/workspace/demo/', '/home/u/workspace/./demo']) {
    it(`opens the created workspace and stops waiting when the agent stored ${typed} resolved`, () => {
      const { store, sockets } = build([mac]);
      store.start();
      sockets['wss://mac']!.open();
      sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
      store.goCreate();
      store.requestCreate('mac', typed, 'claude');
      expect(store.creating).toBe(true);
      sockets['wss://mac']!.deliver({
        type: 'workspaceUpdated',
        workspace: { machineId: 'mac', id: 'demo-1', name: 'demo', projectPath: '/home/u/workspace/demo', command: 'claude', createdAt: 1, lastActivityAt: 1, status: 'needs-feedback' },
      });
      expect(store.creating).toBe(false);
      expect(store.active?.id).toBe('demo-1');
    });
  }

  // Another workspace (a `tarfa spawn`, another device) can appear on the machine meanwhile.
  it('keeps waiting through a new workspace in another folder, then opens the one asked for', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    store.goCreate();
    store.requestCreate('mac', '/home/u/workspace/demo/', 'claude');
    sockets['wss://mac']!.deliver({
      type: 'workspaceUpdated',
      workspace: { machineId: 'mac', id: 'else-1', name: 'else', projectPath: '/home/u/elsewhere', command: 'claude', createdAt: 1, lastActivityAt: 1, status: 'needs-feedback' },
    });
    expect(store.creating).toBe(true);
    expect(store.view).toBe('create');
    expect(store.active).toBeNull();
    sockets['wss://mac']!.deliver({
      type: 'workspaceUpdated',
      workspace: { machineId: 'mac', id: 'demo-1', name: 'demo', projectPath: '/home/u/workspace/demo', command: 'claude', createdAt: 1, lastActivityAt: 1, status: 'needs-feedback' },
    });
    expect(store.creating).toBe(false);
    expect(store.active?.id).toBe('demo-1');
  });

  it('leaves an error off the create form to its own view, as without a pending create', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    store.goCreate();
    store.requestCreate('mac', '/p', 'claude');
    store.cancelCreate();
    expect(store.view).toBe('list');
    sockets['wss://mac']!.deliver({ type: 'error', code: 'internal', message: 'some other failure' });
    expect(store.actionError).toBe('some other failure');
    expect(store.createError).toBeNull();
    expect(store.creating).toBe(true);
  });

  it('gives a create error to the create form even while the folder picker is open', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    store.goCreate();
    store.requestCreate('mac', '/p', 'claude', false, true);
    store.openFolderPicker();
    sockets['wss://mac']!.deliver({ type: 'error', code: 'boxes-unavailable', message: 'down' });
    expect(store.creating).toBe(false);
    expect(store.createError).toBe(msg().errors.agent['boxes-unavailable']);
    expect(store.browseError).toBeNull();
  });

  it('opens the created workspace even while still on the create form', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    store.goCreate();
    store.requestCreate('mac', '/p', 'claude');
    expect(store.view).toBe('create');
    sockets['wss://mac']!.deliver({
      type: 'workspaces',
      workspaces: [
        { machineId: 'mac', id: 'perch-new', name: 'new', projectPath: '/p', command: 'claude', createdAt: 1, lastActivityAt: 1, status: 'needs-feedback' },
      ],
    });
    expect(store.view).toBe('terminal');
    expect(store.active?.id).toBe('perch-new');
  });

  it('focuses the keyboard anchor on create, while the tap gesture is live', () => {
    const { store } = build([mac]);
    store.start();
    let focused = 0;
    store.setKeyboardAnchor(() => (focused += 1));
    store.requestCreate('mac', '/p', 'claude');
    expect(focused).toBe(1);
  });

  it('records the last used machine on create', () => {
    const { store } = build([mac]);
    store.start();
    expect(store.lastMachineId).toBeNull();
    store.requestCreate('mac', '/p', 'claude');
    expect(store.lastMachineId).toBe('mac');
  });

  it('records the last used command on create', () => {
    const storage = memStorage([mac]);
    const settings = new SettingsStore(storage);
    const aggregator = new WorkspaceAggregator();
    const manager = new ConnectionManager({
      secureSocketFactory: () => () => ({ send: () => undefined, close: () => undefined, onMessage: () => undefined, onOpen: () => undefined, onClose: () => undefined }),
      aggregator,
      onMessage: () => undefined,
      onStatus: () => undefined,
      schedule: () => undefined,
    });
    const store = new TarfaStore({ settings, manager, aggregator, ...prompts });
    store.start();
    expect(store.lastCommand).toBeNull();
    store.requestCreate('mac', '/p', 'codex');
    expect(store.lastCommand).toBe('codex');
    expect(new SettingsStore(storage).lastCommand()).toBe('codex');
  });

  it('loads the last used command on start', () => {
    const storage = memStorage([mac]);
    new SettingsStore(storage).setLastCommand('zsh');
    const settings = new SettingsStore(storage);
    const aggregator = new WorkspaceAggregator();
    const manager = new ConnectionManager({
      secureSocketFactory: () => () => ({ send: () => undefined, close: () => undefined, onMessage: () => undefined, onOpen: () => undefined, onClose: () => undefined }),
      aggregator,
      onMessage: () => undefined,
      onStatus: () => undefined,
      schedule: () => undefined,
    });
    const store = new TarfaStore({ settings, manager, aggregator, ...prompts });
    store.start();
    expect(store.lastCommand).toBe('zsh');
  });

  it('closeActive sends only close, no detach', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    const ws = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
    store.open(ws);
    const sentBeforeClose = sockets['wss://mac']!.sent.length;
    store.closeActive();
    const sentAfterClose = sockets['wss://mac']!.sent.slice(sentBeforeClose);
    const parsed = sentAfterClose.map((s) => JSON.parse(s));
    expect(parsed).toContainEqual({ type: 'close', workspaceId: 'perch-a' });
    expect(parsed.some((m: unknown) => typeof m === 'object' && m !== null && (m as Record<string, unknown>).type === 'detach')).toBe(false);
  });

  it('close(ws) closes a listed workspace without opening it, the active one left alone', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    const base = { machineId: 'mac', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
    store.open({ ...base, id: 'perch-a', name: 'a' });
    const before = sockets['wss://mac']!.sent.length;
    store.close({ ...base, id: 'perch-b', name: 'b' });
    const parsed = sockets['wss://mac']!.sent.slice(before).map((s) => JSON.parse(s));
    expect(parsed).toEqual([{ type: 'close', workspaceId: 'perch-b' }]);
    expect(store.active?.id).toBe('perch-a');
    expect(store.view).toBe('terminal');
    store.close({ ...base, id: 'perch-a', name: 'a' });
    expect(store.active).toBeNull();
    expect(store.view).toBe('list');
  });

  it('setStage(ws, name) moves a listed workspace to a stage without opening it', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    const base = { machineId: 'mac', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
    const before = sockets['wss://mac']!.sent.length;
    store.setStage({ ...base, id: 'perch-b', name: 'b' }, 'In progress');
    const parsed = sockets['wss://mac']!.sent.slice(before).map((s) => JSON.parse(s));
    expect(parsed).toEqual([{ type: 'setStage', workspaceId: 'perch-b', stage: 'In progress' }]);
    expect(store.active).toBeNull();
    expect(store.view).toBe('list');
  });

  it('toggleMachine disables a machine and persists the flag', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    store.toggleMachine('mac');
    expect(store.machines[0]?.enabled).toBe(false);
  });

  it('moveMachine reorders the machines without reconnecting any', () => {
    const mini = { id: 'mini', name: 'Mini', addresses: ['wss://mini'], agentKey: generateAgentKeys().x25519.publicKey };
    const { store, sockets } = build([mac, mini]);
    store.start();
    const macSocket = sockets['wss://mac'];
    const miniSocket = sockets['wss://mini'];
    store.moveMachine('mini', 0);
    expect(store.machines.map((m) => m.id)).toEqual(['mini', 'mac']);
    expect(sockets['wss://mac']).toBe(macSocket);
    expect(sockets['wss://mini']).toBe(miniSocket);
    const after = store.machines;
    store.refreshMachines();
    expect(store.machines).toBe(after);
  });

  // Another page context reordering the list must not rebuild this one's connections.
  it('takes up an order changed by another page context without reconnecting', () => {
    const mini = { id: 'mini', name: 'Mini', addresses: ['wss://mini'], agentKey: generateAgentKeys().x25519.publicKey };
    const { store, sockets, storage } = build([mac, mini]);
    store.start();
    const macSocket = sockets['wss://mac'];
    const miniSocket = sockets['wss://mini'];
    storage.write('tarfa.machines', JSON.stringify([...store.machines].reverse()));
    store.refreshMachines();
    expect(store.machines.map((m) => m.id)).toEqual(['mini', 'mac']);
    expect(sockets['wss://mac']).toBe(macSocket);
    expect(sockets['wss://mini']).toBe(miniSocket);
  });

  it('toggleMachine re-enables a disabled machine and reconnects', () => {
    const { store, sockets } = build([{ ...mac, enabled: false }]);
    store.start();
    expect(sockets['wss://mac']).toBeUndefined();
    store.toggleMachine('mac');
    expect(store.machines[0]?.enabled).toBe(true);
    expect(sockets['wss://mac']).toBeDefined();
  });
});

describe('TarfaStore file browser', () => {
  function openWorkspace() {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    const ws = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/home/u/proj', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
    store.open(ws);
    return { store, sockets, ws };
  }

  it('openBrowser confines to the project path and requests its entries', () => {
    const { store, sockets } = openWorkspace();
    store.openBrowser();
    expect(store.view).toBe('browser');
    expect(store.browserRoot).toBe('/home/u/proj');
    const parsed = sockets['wss://mac']!.sent.map((s) => JSON.parse(s));
    expect(parsed).toContainEqual({ type: 'browseDir', path: '/home/u/proj' });
  });

  it('keeps the active workspace while browsing (no detach)', () => {
    const { store, sockets } = openWorkspace();
    store.openBrowser();
    const parsed = sockets['wss://mac']!.sent.map((s) => JSON.parse(s));
    expect(parsed.some((m) => m.type === 'detach')).toBe(false);
    expect(store.active?.id).toBe('perch-a');
  });

  it('browseInto requests a subdirectory on the active machine', () => {
    const { store, sockets } = openWorkspace();
    store.openBrowser();
    store.browseInto('/home/u/proj/src');
    const parsed = sockets['wss://mac']!.sent.map((s) => JSON.parse(s));
    expect(parsed).toContainEqual({ type: 'browseDir', path: '/home/u/proj/src' });
  });

  it('stores dirEntries with files from the agent', () => {
    const { store } = openWorkspace();
    store.openBrowser();
    store.handleMessage('mac', { type: 'dirEntries', path: '/home/u/proj', subdirs: ['/home/u/proj/src'], files: ['/home/u/proj/README.md'] });
    expect(store.dirEntries).toEqual({ path: '/home/u/proj', subdirs: ['/home/u/proj/src'], files: ['/home/u/proj/README.md'] });
  });

  it('closeBrowser returns to the terminal without clearing active', () => {
    const { store } = openWorkspace();
    store.openBrowser();
    store.closeBrowser();
    expect(store.view).toBe('terminal');
    expect(store.active?.id).toBe('perch-a');
  });

  it('surfaces an agent error while browsing instead of hanging', () => {
    const { store } = openWorkspace();
    store.openBrowser();
    store.handleMessage('mac', { type: 'error', code: 'internal', message: 'path outside allowed roots: /x' });
    expect(store.browseError).toBe('path outside allowed roots: /x');
  });

  it('clears a prior browse error when entries arrive', () => {
    const { store } = openWorkspace();
    store.openBrowser();
    store.handleMessage('mac', { type: 'error', code: 'internal', message: 'boom' });
    store.handleMessage('mac', { type: 'dirEntries', path: '/home/u/proj', subdirs: [], files: [] });
    expect(store.browseError).toBeNull();
  });

  it('ignores agent errors when not browsing', () => {
    const { store } = openWorkspace();
    store.handleMessage('mac', { type: 'error', code: 'internal', message: 'unrelated' });
    expect(store.browseError).toBeNull();
  });

  // Without this, an agent refusal (e.g. parking a workspace with no resumable Claude
  // session) is dropped on the floor and the action silently appears to do nothing.
  it('surfaces an agent error with no owning view as an action error', () => {
    const { store } = openWorkspace();
    store.handleMessage('mac', {
      type: 'error',
      code: 'not-restorable',
      message: 'cannot park: no Claude session to resume',
    });
    expect(store.actionError).toBe(msg().errors.agent['not-restorable']);
  });

  it('keeps a notice for each device enrolled on a machine until it is dismissed', () => {
    const { store } = openWorkspace();
    store.handleMessage('mac', { type: 'deviceEnrolled', id: 'c590-c6a1-9f8d', name: 'Android · Chrome', at: '2026-11-05T10:00:00.000Z' });
    store.handleMessage('mac', { type: 'deviceEnrolled', id: 'aaaa-bbbb-cccc', name: 'iPhone', at: '2026-11-05T10:01:00.000Z' });
    expect(store.deviceNotices.map((n) => [n.machine, n.id, n.name])).toEqual([
      ['Mac', 'c590-c6a1-9f8d', 'Android · Chrome'],
      ['Mac', 'aaaa-bbbb-cccc', 'iPhone'],
    ]);
    store.dismissDeviceNotice(store.deviceNotices[0]!);
    expect(store.deviceNotices.map((n) => n.id)).toEqual(['aaaa-bbbb-cccc']);
  });

  it('shows a box grant request with the workspace name, and sends one decision for it', () => {
    const { store, sockets } = openWorkspace();
    sockets['wss://mac']!.deliver({ type: 'workspaces', workspaces: [{ machineId: 'agent-id', id: 'perch-a', name: 'fix invoices', projectPath: '/p', command: 'box', createdAt: 0, lastActivityAt: 0, status: 'working' }] });
    const request = { id: 'g1', workspaceId: 'perch-a', role: 'web-dev', grant: 'prod-read', label: 'Read prod', minutes: 30, reason: 'one row', askedAt: '2026-12-25T10:00:00.000Z' };
    store.handleMessage('mac', { type: 'grantRequests', requests: [request] });
    expect(store.grantAsks).toEqual([{ machineId: 'mac', machine: 'Mac', workspace: 'fix invoices', request, deciding: false }]);

    store.decideGrant(store.grantAsks[0]!, true);
    store.decideGrant(store.grantAsks[0]!, false);
    const decisions = sockets['wss://mac']!.sent.map((m) => JSON.parse(m)).filter((m) => m.type === 'decideGrant');
    expect(decisions).toEqual([{ type: 'decideGrant', id: 'g1', approve: true }]);
    expect(store.grantAsks[0]!.deciding).toBe(true);

    store.handleMessage('mac', { type: 'grantDecided', id: 'g1', approved: true, ok: false, error: 'the host could not give the grant' });
    expect(store.actionError).toBe('the host could not give the grant');
    store.handleMessage('mac', { type: 'grantRequests', requests: [] });
    expect(store.grantAsks).toEqual([]);
  });

  it("shows the open workspace its own request, and fetches its grant history on demand", () => {
    const { store, sockets } = openWorkspace();
    sockets['wss://mac']!.deliver({ type: 'workspaces', workspaces: [{ machineId: 'agent-id', id: 'perch-a', name: 'fix invoices', projectPath: '/p', command: 'box', createdAt: 0, lastActivityAt: 0, status: 'working' }, { machineId: 'agent-id', id: 'perch-b', name: 'other', projectPath: '/p', command: 'box', createdAt: 0, lastActivityAt: 0, status: 'working' }] });
    const request = { id: 'g1', workspaceId: 'perch-b', role: 'web-dev', grant: 'prod-read', label: 'Read prod', minutes: 30, reason: 'one row', askedAt: '2026-12-25T10:00:00.000Z' };
    store.handleMessage('mac', { type: 'grantRequests', requests: [request] });
    store.active = store.workspaces.find((w) => w.id === 'perch-a')!;
    expect(store.activeGrantAsk).toBeNull();
    store.active = store.workspaces.find((w) => w.id === 'perch-b')!;
    expect(store.activeGrantAsk?.request).toEqual(request);

    const sent = () => sockets['wss://mac']!.sent.map((m) => JSON.parse(m)).filter((m) => m.type === 'grantHistory');
    store.openGrantHistory();
    expect(sent()).toEqual([{ type: 'grantHistory', workspaceId: 'perch-b' }]);
    expect(store.grantHistory).toEqual({ machineId: 'mac', workspaceId: 'perch-b', entries: null });
    const entry = { kind: 'request' as const, ...request, outcome: 'waiting' as const };
    store.handleMessage('mac', { type: 'grantHistory', workspaceId: 'perch-a', entries: [] });
    expect(store.grantHistory?.entries).toBeNull();
    store.handleMessage('mac', { type: 'grantHistory', workspaceId: 'perch-b', entries: [entry] });
    expect(store.grantHistory?.entries).toEqual([entry]);
    store.handleMessage('mac', { type: 'grantRequests', requests: [] });
    expect(sent()).toHaveLength(2);
    store.closeGrantHistory();
    expect(store.grantHistory).toBeNull();
    store.openGrantHistory();
    store.back();
    expect(store.grantHistory).toBeNull();
  });

  it('drops a machine grant requests when its session ends', () => {
    const { store } = openWorkspace();
    store.setStatus('mac', 'online');
    store.handleMessage('mac', { type: 'grantRequests', requests: [{ id: 'g1', workspaceId: 'perch-a', role: 'r', grant: 'g', label: 'L', minutes: 5, reason: 'x', askedAt: 't' }] });
    expect(store.grantAsks).toHaveLength(1);
    store.setStatus('mac', 'offline');
    expect(store.grantAsks).toEqual([]);
  });

  it('dismisses an action error', () => {
    const { store } = openWorkspace();
    store.handleMessage('mac', { type: 'error', code: 'not-restorable', message: 'nope' });
    store.dismissActionError();
    expect(store.actionError).toBeNull();
  });

  it('never surfaces bad_message as an action error', () => {
    const { store } = openWorkspace();
    store.handleMessage('mac', { type: 'error', code: 'bad_message', message: 'protocol noise' });
    expect(store.actionError).toBeNull();
  });

  it('ignores a bad_message protocol error (version-skew heartbeat) without surfacing it', () => {
    // An agent that predates `ping` answers it with a bad_message error. That's harmless
    // protocol noise, not a failed user action, so it must not pop up in an open view.
    const { store } = openWorkspace();
    store.openBrowser();
    store.handleMessage('mac', { type: 'error', code: 'bad_message', message: 'Invalid input' });
    expect(store.browseError).toBeNull();
  });
});

describe('TarfaStore folder picker', () => {
  function connected() {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    return { store, sockets };
  }

  it('goCreate asks each machine for its project roots', () => {
    const { store, sockets } = connected();
    store.goCreate();
    const parsed = sockets['wss://mac']!.sent.map((s) => JSON.parse(s));
    expect(parsed).toContainEqual({ type: 'listRoots' });
  });

  // Opening the form while the machine is still connecting must not leave Browse disabled for good.
  it('asks a machine that comes online while the create form is open for its roots and recent paths', () => {
    const { store, sockets } = build([mac]);
    store.start();
    store.goCreate();
    // The real socket drops what is sent before its session is up.
    sockets['wss://mac']!.sent.length = 0;
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    // What main.ts wires the manager's status to; this harness only records it.
    store.setStatus('mac', 'online');
    const parsed = sockets['wss://mac']!.sent.map((s) => JSON.parse(s));
    expect(parsed).toContainEqual({ type: 'listRoots' });
    expect(parsed).toContainEqual({ type: 'getRecentPaths' });
  });

  it('stores the roots a machine reports', () => {
    const { store } = connected();
    store.handleMessage('mac', { type: 'roots', roots: ['/home/u/workspace', '/srv/code'] });
    expect(store.machineRoots['mac']).toEqual(['/home/u/workspace', '/srv/code']);
  });

  it('stores the launchers a machine reports, per machine', () => {
    const { store } = connected();
    store.handleMessage('mac', { type: 'launchers', detected: ['claude'], custom: ['pi'] });
    expect(store.machineLaunchers['mac']).toEqual({ detected: ['claude'], custom: ['pi'] });
    expect(store.machineLaunchers['mini']).toBeUndefined();
  });

  it('asks for the launchers when the create form opens', () => {
    const { store, sockets } = connected();
    store.goCreate();
    const sent = sockets['wss://mac']!.sent.map((s) => JSON.parse(s));
    expect(sent).toContainEqual({ type: 'listLaunchers' });
  });

  it('sends remember only when asked, and forgetLauncher on request', () => {
    const { store, sockets } = connected();
    store.requestCreate('mac', '/p', 'pi', true);
    store.forgetLauncher('mac', 'pi');
    const sent = sockets['wss://mac']!.sent.map((s) => JSON.parse(s));
    expect(sent).toContainEqual({ type: 'create', projectPath: '/p', command: 'pi', remember: true });
    expect(sent).toContainEqual({ type: 'forgetLauncher', command: 'pi' });
    store.requestCreate('mac', '/p', 'claude');
    const last = sockets['wss://mac']!.sent.map((s) => JSON.parse(s)).at(-1);
    expect(last).toEqual({ type: 'create', projectPath: '/p', command: 'claude' });
  });

  it('offers boxes only on a machine whose agent advertises them', () => {
    const { store } = build([mac]);
    store.setAgent('mac', { features: ['lastReply'] });
    expect(store.supportsBoxes('mac')).toBe(false);
    store.setAgent('mac', { features: ['lastReply', 'boxes'] });
    expect(store.supportsBoxes('mac')).toBe(true);
  });

  it('is creating from the request until the agent answers, or its machine drops', () => {
    const { store, sockets } = connected();
    store.goCreate();
    expect(store.creating).toBe(false);
    store.requestCreate('mac', '/p', 'claude', false, true);
    expect(store.creating).toBe(true);
    sockets['wss://mac']!.deliver({ type: 'error', code: 'boxes-unavailable', message: 'down' });
    expect(store.creating).toBe(false);
    store.requestCreate('mac', '/p', 'claude', false, true);
    store.setStatus('mac', 'offline');
    expect(store.creating).toBe(false);
    store.setStatus('mac', 'online');
    expect(store.creating).toBe(false);
  });

  it('is no longer creating once the created workspace arrives', () => {
    const { store, sockets } = connected();
    store.goCreate();
    store.requestCreate('mac', '/p', 'claude');
    sockets['wss://mac']!.deliver({ type: 'workspaceUpdated', workspace: { machineId: 'x', id: 'p-1', name: 'p', projectPath: '/p', command: 'claude', createdAt: 1, lastActivityAt: 1, status: 'needs-feedback' } });
    expect(store.creating).toBe(false);
  });

  it('sends box only for a boxed create', () => {
    const { store, sockets } = connected();
    store.requestCreate('mac', '/p', 'claude', false, true);
    const last = sockets['wss://mac']!.sent.map((s) => JSON.parse(s)).at(-1);
    expect(last).toEqual({ type: 'create', projectPath: '/p', command: 'claude', box: true });
  });

  it('words a boxed refusal on the create form by its code', () => {
    const { store, sockets } = connected();
    store.goCreate();
    store.requestCreate('mac', '/p', 'claude', false, true);
    sockets['wss://mac']!.deliver({ type: 'error', code: 'boxes-unavailable', message: 'boxed workspaces need the box VM: run pnpm box vm up' });
    expect(store.createError).toBe(msg().errors.agent['boxes-unavailable']);
  });

  it('words the box refusals and park refusal by code, and keeps the agent text for other codes', () => {
    const { store, sockets } = connected();
    for (const code of ['park-boxed', 'boxes-unavailable', 'not-restorable', 'boxes-need-title-lock', 'box-missing'] as const) {
      sockets['wss://mac']!.deliver({ type: 'error', code, message: 'agent text' });
      expect(store.actionError).toBe(msg().errors.agent[code]);
    }
    sockets['wss://mac']!.deliver({ type: 'error', code: 'internal', message: 'agent text' });
    expect(store.actionError).toBe('agent text');
  });

  const withKills = (oomKills: number | undefined) => ({
    cpuPercent: 12,
    memory: { usedBytes: 100, totalBytes: 400 },
    swapUsedBytes: 0,
    limit: { usedBytes: 90, totalBytes: 100, stallPercent: 0, ...(oomKills !== undefined && { oomKills }) },
  });

  it('stores the load a machine reports, keyed by connection id', () => {
    const { store } = connected();
    const stats = {
      cpuPercent: 12,
      memory: { usedBytes: 100, totalBytes: 400 },
      swapUsedBytes: 0,
      limit: { usedBytes: 90, totalBytes: 100, stallPercent: 0 },
    };
    store.handleMessage('mac', { type: 'stats', stats });
    expect(store.machineStats['mac']).toEqual(stats);
    expect(store.machineStats['mini']).toBeUndefined();
  });

  // A reading is only true for the moment it was taken. Keeping the last one after the
  // socket dies would show a minutes-old load as if it were current.
  it('drops a machine load reading when that machine goes offline', () => {
    const { store } = connected();
    const stats = { cpuPercent: 12, memory: { usedBytes: 100, totalBytes: 400 }, swapUsedBytes: 0 };
    store.handleMessage('mac', { type: 'stats', stats });
    store.handleMessage('mini', { type: 'stats', stats });
    store.setStatus('mac', 'offline');
    expect(store.machineStats['mac']).toBeUndefined();
    expect(store.machineStats['mini']).toEqual(stats);
  });

  // Rewriting an entry rebuilds every connection with no `offline`: each old session is gone, and
  // what it held (the load reading, a dictation, a media request) is dropped as on a drop.
  it('drops what a session held when its connection is rebuilt from online', () => {
    const { store } = connected();
    const stats = { cpuPercent: 12, memory: { usedBytes: 100, totalBytes: 400 }, swapUsedBytes: 0 };
    store.setStatus('mac', 'online');
    store.handleMessage('mac', { type: 'stats', stats });
    store.setStatus('mac', 'connecting');
    expect(store.machineStats['mac']).toBeUndefined();
  });

  // The kill counter is cumulative for the life of the cgroup, so its absolute value says
  // nothing. Only growth since this client started watching means a kill the user just had.
  it('reports no kills from the first reading it sees, however high the counter', () => {
    const { store } = connected();
    store.handleMessage('mac', { type: 'stats', stats: withKills(7) });
    expect(store.oomKillsSince('mac')).toBe(0);
  });

  it('reports the growth in the kill counter since the first reading', () => {
    const { store } = connected();
    store.handleMessage('mac', { type: 'stats', stats: withKills(7) });
    store.handleMessage('mac', { type: 'stats', stats: withKills(9) });
    expect(store.oomKillsSince('mac')).toBe(2);
  });

  // A kill that lands while the phone is backgrounded is exactly the one worth surfacing, so
  // the baseline must outlive the socket even though the reading itself does not.
  it('keeps counting across a reconnect', () => {
    const { store } = connected();
    store.handleMessage('mac', { type: 'stats', stats: withKills(7) });
    store.setStatus('mac', 'offline');
    store.setStatus('mac', 'online');
    store.handleMessage('mac', { type: 'stats', stats: withKills(8) });
    expect(store.oomKillsSince('mac')).toBe(1);
  });

  // The counter lives in the cgroup; if that is recreated it restarts at zero, and a
  // negative delta would otherwise read as a permanent all-clear.
  it('re-baselines when the counter goes backwards', () => {
    const { store } = connected();
    store.handleMessage('mac', { type: 'stats', stats: withKills(7) });
    store.handleMessage('mac', { type: 'stats', stats: withKills(1) });
    expect(store.oomKillsSince('mac')).toBe(0);
  });

  it('reports no kills for a machine that never sent a counter', () => {
    const { store } = connected();
    store.handleMessage('mac', { type: 'stats', stats: withKills(undefined) });
    expect(store.oomKillsSince('mac')).toBe(0);
    expect(store.oomKillsSince('mini')).toBe(0);
  });

  it('stores the dictation vocabulary a machine reports', () => {
    const { store } = connected();
    store.handleMessage('mac', { type: 'keyterms', keyterms: ['Tarfa', 'HeliBoard'] });
    expect(store.machineKeyterms['mac']).toEqual(['Tarfa', 'HeliBoard']);
  });

  // Every machine links the same dotfiles vocabulary, so the union is what goes to the API.
  it('unions the machines vocabularies for a dictation request, without duplicates', () => {
    const { store } = connected();
    store.handleMessage('mac', { type: 'keyterms', keyterms: ['Tarfa', 'worktree'] });
    store.handleMessage('mini', { type: 'keyterms', keyterms: ['tarfa', 'tmux'] });
    expect(store.keyterms()).toEqual(['Tarfa', 'worktree', 'tmux']);
  });

  it('has an empty vocabulary before any machine replies', () => {
    const { store } = connected();
    expect(store.keyterms()).toEqual([]);
  });

  it('openFolderPicker marks the picker active and clears stale entries', () => {
    const { store } = connected();
    store.dirEntries = { path: '/x', subdirs: [], files: [] };
    store.browseError = 'old';
    store.openFolderPicker();
    expect(store.pickerActive).toBe(true);
    expect(store.dirEntries).toBeNull();
    expect(store.browseError).toBeNull();
  });

  it('pickerBrowse requests a directory on the chosen machine', () => {
    const { store, sockets } = connected();
    store.openFolderPicker();
    store.pickerBrowse('mac', '/home/u/workspace/perch');
    const parsed = sockets['wss://mac']!.sent.map((s) => JSON.parse(s));
    expect(parsed).toContainEqual({ type: 'browseDir', path: '/home/u/workspace/perch' });
  });

  it('pickerMakeDir asks the agent to create a folder in the chosen parent', () => {
    const { store, sockets } = connected();
    store.openFolderPicker();
    store.pickerMakeDir('mac', '/home/u/workspace', 'new-folder');
    const parsed = sockets['wss://mac']!.sent.map((s) => JSON.parse(s));
    expect(parsed).toContainEqual({ type: 'makeDir', parent: '/home/u/workspace', name: 'new-folder' });
  });

  it('stores dirEntries from the agent while picking', () => {
    const { store } = connected();
    store.openFolderPicker();
    store.pickerBrowse('mac', '/home/u/workspace');
    store.handleMessage('mac', { type: 'dirEntries', path: '/home/u/workspace', subdirs: ['/home/u/workspace/perch'], files: [] });
    expect(store.dirEntries).toEqual({ path: '/home/u/workspace', subdirs: ['/home/u/workspace/perch'], files: [] });
  });

  it('surfaces an agent error while picking instead of hanging', () => {
    const { store } = connected();
    store.openFolderPicker();
    store.pickerBrowse('mac', '/outside');
    store.handleMessage('mac', { type: 'error', code: 'internal', message: 'path outside allowed roots: /outside' });
    expect(store.browseError).toBe('path outside allowed roots: /outside');
    expect(store.viewError).toBeNull();
  });

  it('closeFolderPicker clears the active flag', () => {
    const { store } = connected();
    store.openFolderPicker();
    store.closeFolderPicker();
    expect(store.pickerActive).toBe(false);
  });

  it('does not treat agent errors as a browse failure once the picker is closed', () => {
    const { store } = connected();
    store.openFolderPicker();
    store.closeFolderPicker();
    store.handleMessage('mac', { type: 'error', code: 'internal', message: 'unrelated' });
    expect(store.browseError).toBeNull();
  });
});

describe('TarfaStore file viewer', () => {
  function openWorkspace() {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    store.setStatus('mac', 'online');
    const ws = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/home/u/proj', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
    store.open(ws);
    return { store, sockets, ws };
  }

  // Answers the pending in-session media read the way the agent does.
  function answerMedia(sockets: ReturnType<typeof build>['sockets'], result: string, bytes?: Uint8Array) {
    const sent = sockets['wss://mac']!.sent.map((m) => JSON.parse(m) as { type: string; id?: string; path?: string });
    const request = sent.filter((m) => m.type === 'readMedia').at(-1)!;
    const deliver = sockets['wss://mac']!.deliver;
    if (!bytes) {
      deliver({ type: 'media', id: request.id, result });
      return request;
    }
    const path = request.path ?? '';
    const mediaType = imageMediaType(path) || pdfMediaType(path) || audioMediaType(path);
    deliver({ type: 'media', id: request.id, result, mediaType, size: bytes.length });
    deliver({ type: 'mediaChunk', id: request.id, seq: 0, data: Buffer.from(bytes).toString('base64') });
    return request;
  }

  it('openFile requests the file and switches to the viewer', () => {
    const { store, sockets } = openWorkspace();
    store.openFile('/home/u/proj/a.txt');
    expect(store.view).toBe('viewer');
    const parsed = sockets['wss://mac']!.sent.map((s) => JSON.parse(s));
    expect(parsed).toContainEqual({ type: 'readFile', path: '/home/u/proj/a.txt' });
  });

  it('showImageNeighbor opens the next/previous image and reports position', () => {
    const { store } = openWorkspace();
    store.dirEntries = {
      path: '/home/u/proj',
      subdirs: [],
      files: ['/home/u/proj/README.md', '/home/u/proj/a.png', '/home/u/proj/b.png'],
    };
    store.openFile('/home/u/proj/a.png');
    expect(store.imagePosition).toEqual({ index: 1, count: 2 });

    store.showImageNeighbor(1);
    expect(store.fileView?.path).toBe('/home/u/proj/b.png');
    expect(store.imagePosition).toEqual({ index: 2, count: 2 });

    store.showImageNeighbor(1); // at the end → no-op
    expect(store.fileView?.path).toBe('/home/u/proj/b.png');
  });

  it('showAudioNeighbor opens the next/previous audio by filename and reports position', () => {
    const { store } = openWorkspace();
    store.dirEntries = {
      path: '/home/u/proj',
      subdirs: [],
      files: ['/home/u/proj/README.md', '/home/u/proj/track10.mp3', '/home/u/proj/track2.mp3'],
    };
    // Ordered by filename: track2 before track10.
    store.openFile('/home/u/proj/track2.mp3');
    expect(store.audioPosition).toEqual({ index: 1, count: 2 });

    store.showAudioNeighbor(1);
    expect(store.fileView?.path).toBe('/home/u/proj/track10.mp3');
    expect(store.audioPosition).toEqual({ index: 2, count: 2 });

    store.showAudioNeighbor(-1);
    expect(store.fileView?.path).toBe('/home/u/proj/track2.mp3');

    store.showAudioNeighbor(-1); // at the start → no-op
    expect(store.fileView?.path).toBe('/home/u/proj/track2.mp3');
  });

  it('showAudioNeighbor is a no-op without dirEntries', () => {
    const { store } = openWorkspace();
    store.openFile('/home/u/proj/track2.mp3');
    store.showAudioNeighbor(1);
    expect(store.fileView?.path).toBe('/home/u/proj/track2.mp3');
    expect(store.audioPosition).toBeNull();
  });

  it('showImageNeighbor is a no-op without dirEntries', () => {
    const { store } = openWorkspace();
    store.openFile('/home/u/proj/a.png');
    store.showImageNeighbor(1);
    expect(store.fileView?.path).toBe('/home/u/proj/a.png');
    expect(store.imagePosition).toBeNull();
  });

  it('decodes fileContents to UTF-8 text (no mojibake)', () => {
    const { store } = openWorkspace();
    store.openFile('/home/u/proj/a.txt');
    const data = Buffer.from('café ✓\n', 'utf8').toString('base64');
    store.handleMessage('mac', { type: 'fileContents', path: '/home/u/proj/a.txt', data, truncated: false, binary: false });
    expect(store.fileView).toEqual({ path: '/home/u/proj/a.txt', text: 'café ✓\n', mediaType: '', blobUrl: '', truncated: false, binary: false });
  });

  it('marks a binary fileContents with empty text', () => {
    const { store } = openWorkspace();
    store.openFile('/home/u/proj/blob.bin');
    store.handleMessage('mac', { type: 'fileContents', path: '/home/u/proj/blob.bin', data: '', truncated: false, binary: true });
    expect(store.fileView?.binary).toBe(true);
    expect(store.fileView?.text).toBe('');
  });

  it('passes the truncated flag through', () => {
    const { store } = openWorkspace();
    store.openFile('/home/u/proj/big.log');
    const data = Buffer.from('partial', 'utf8').toString('base64');
    store.handleMessage('mac', { type: 'fileContents', path: '/home/u/proj/big.log', data, truncated: true, binary: false });
    expect(store.fileView?.truncated).toBe(true);
  });

  it('opens an image inside the session and exposes a blob object URL', async () => {
    URL.createObjectURL = vi.fn(() => 'blob:fake');
    URL.revokeObjectURL = vi.fn();
    const { store, sockets } = openWorkspace();

    store.openFile('/home/u/proj/a.png');
    // Synchronously enters the viewer as an image, before the bytes arrive.
    expect(store.view).toBe('viewer');
    expect(store.fileView).toMatchObject({ path: '/home/u/proj/a.png', mediaType: 'image/png', blobUrl: '' });
    // Media bytes never ride readFile.
    expect(sockets['wss://mac']!.sent.map((s) => JSON.parse(s)).some((m) => m.type === 'readFile')).toBe(false);

    expect(answerMedia(sockets, 'ok', new Uint8Array([1, 2, 3]))).toMatchObject({ path: '/home/u/proj/a.png' });
    await vi.waitFor(() => expect(store.fileView?.blobUrl).toBe('blob:fake'));
  });

  it('marks an over-cap image truncated with no url', async () => {
    const { store, sockets } = openWorkspace();
    store.openFile('/home/u/proj/big.jpg');
    answerMedia(sockets, 'too-large');
    await vi.waitFor(() => expect(store.fileView?.truncated).toBe(true));
    expect(store.fileView?.blobUrl).toBe('');
  });

  it('opens a pdf inside the session and exposes a blob object URL (no readFile)', async () => {
    URL.createObjectURL = vi.fn(() => 'blob:pdf');
    URL.revokeObjectURL = vi.fn();
    const { store, sockets } = openWorkspace();

    store.openFile('/home/u/proj/doc.pdf');
    expect(store.view).toBe('viewer');
    expect(store.fileView).toMatchObject({ path: '/home/u/proj/doc.pdf', mediaType: 'application/pdf', blobUrl: '' });
    expect(sockets['wss://mac']!.sent.map((s) => JSON.parse(s)).some((m) => m.type === 'readFile')).toBe(false);

    expect(answerMedia(sockets, 'ok', new Uint8Array([0x25, 0x50, 0x44, 0x46]))).toMatchObject({ path: '/home/u/proj/doc.pdf' });
    await vi.waitFor(() => expect(store.fileView?.blobUrl).toBe('blob:pdf'));
  });

  it('opens an audio file inside the session and exposes a blob object URL (no readFile)', async () => {
    URL.createObjectURL = vi.fn(() => 'blob:audio');
    URL.revokeObjectURL = vi.fn();
    const { store, sockets } = openWorkspace();

    store.openFile('/home/u/proj/clip.mp3');
    expect(store.view).toBe('viewer');
    expect(store.fileView).toMatchObject({ path: '/home/u/proj/clip.mp3', mediaType: 'audio/mpeg', blobUrl: '' });
    expect(sockets['wss://mac']!.sent.map((s) => JSON.parse(s)).some((m) => m.type === 'readFile')).toBe(false);

    expect(answerMedia(sockets, 'ok', new Uint8Array([0x49, 0x44, 0x33]))).toMatchObject({ path: '/home/u/proj/clip.mp3' });
    await vi.waitFor(() => expect(store.fileView?.blobUrl).toBe('blob:audio'));
  });

  it('marks an over-cap pdf truncated with no url', async () => {
    const { store, sockets } = openWorkspace();
    store.openFile('/home/u/proj/big.pdf');
    answerMedia(sockets, 'too-large');
    await vi.waitFor(() => expect(store.fileView?.truncated).toBe(true));
    expect(store.fileView?.blobUrl).toBe('');
  });

  it('sets viewError when the agent fails the read', async () => {
    const { store, sockets } = openWorkspace();
    store.openFile('/home/u/proj/a.png');
    answerMedia(sockets, 'error');
    await vi.waitFor(() => expect(store.viewError).toBe("Couldn't load this file: the agent could not read it."));
  });

  it('words a failed read in French', async () => {
    const { store, sockets } = openWorkspace();
    setLanguage('fr');
    try {
      store.openFile('/home/u/proj/a.png');
      answerMedia(sockets, 'not-found');
      await vi.waitFor(() => expect(store.viewError).toBe('Impossible de charger ce fichier\u202f: il est introuvable.'));
    } finally {
      setLanguage('en');
    }
  });

  it('sets viewError when the machine drops mid-read', async () => {
    const { store } = openWorkspace();
    store.openFile('/home/u/proj/a.png');
    store.setStatus('mac', 'offline');
    await vi.waitFor(() => expect(store.viewError).toBe("Couldn't load this file."));
  });

  it('surfaces an agent error while viewing instead of hanging', () => {
    const { store } = openWorkspace();
    store.openFile('/home/u/proj/a.txt');
    store.handleMessage('mac', { type: 'error', code: 'internal', message: 'denied' });
    expect(store.viewError).toBe('denied');
  });

  it('closeViewer returns to the browser', () => {
    const { store } = openWorkspace();
    store.openFile('/home/u/proj/a.txt');
    store.closeViewer();
    expect(store.view).toBe('browser');
  });

  it('loads the wrap preference on start (defaults on)', () => {
    const { store } = build([mac]);
    store.start();
    expect(store.fileWrap).toBe(true);
  });

  it('setFileWrap updates state and persists across a reload', () => {
    const storage = memStorage([mac]);
    const settings = new SettingsStore(storage);
    const aggregator = new WorkspaceAggregator();
    const manager = new ConnectionManager({
      secureSocketFactory: () => () => ({ send: () => undefined, close: () => undefined, onMessage: () => undefined, onOpen: () => undefined, onClose: () => undefined }),
      aggregator,
      onMessage: () => undefined,
      onStatus: () => undefined,
      schedule: () => undefined,
    });
    const store = new TarfaStore({ settings, manager, aggregator, ...prompts });
    store.start();
    store.setFileWrap(false);
    expect(store.fileWrap).toBe(false);
    expect(new SettingsStore(storage).fileWrap()).toBe(false);
  });

  it('loads the folder filter on start (defaults to empty)', () => {
    const { store } = build([mac]);
    store.start();
    expect(store.folderFilter).toEqual([]);
  });

  it('setFolderFilter updates state and persists across a reload', () => {
    const storage = memStorage([mac]);
    const settings = new SettingsStore(storage);
    const aggregator = new WorkspaceAggregator();
    const manager = new ConnectionManager({
      secureSocketFactory: () => () => ({ send: () => undefined, close: () => undefined, onMessage: () => undefined, onOpen: () => undefined, onClose: () => undefined }),
      aggregator,
      onMessage: () => undefined,
      onStatus: () => undefined,
      schedule: () => undefined,
    });
    const store = new TarfaStore({ settings, manager, aggregator, ...prompts });
    store.start();
    store.setFolderFilter(['api']);
    expect(store.folderFilter).toEqual(['api']);
    expect(new SettingsStore(storage).folderFilter()).toEqual(['api']);
  });

  it('loads the hidden folders and filter mode on start (defaults to empty / show-only)', () => {
    const { store } = build([mac]);
    store.start();
    expect(store.folderHidden).toEqual([]);
    expect(store.folderFilterMode).toBe('only');
  });

  it('setFolderHidden and setFolderFilterMode update state and persist across a reload', () => {
    const storage = memStorage([mac]);
    const settings = new SettingsStore(storage);
    const aggregator = new WorkspaceAggregator();
    const manager = new ConnectionManager({
      secureSocketFactory: () => () => ({ send: () => undefined, close: () => undefined, onMessage: () => undefined, onOpen: () => undefined, onClose: () => undefined }),
      aggregator,
      onMessage: () => undefined,
      onStatus: () => undefined,
      schedule: () => undefined,
    });
    const store = new TarfaStore({ settings, manager, aggregator, ...prompts });
    store.start();
    store.setFolderHidden(['acme']);
    store.setFolderFilterMode('hide');
    expect(store.folderHidden).toEqual(['acme']);
    expect(store.folderFilterMode).toBe('hide');
    const reloaded = new SettingsStore(storage);
    expect(reloaded.folderHidden()).toEqual(['acme']);
    expect(reloaded.folderFilterMode()).toBe('hide');
  });

  it('loads the terminal font size on start (defaults to 13)', () => {
    const { store } = build([mac]);
    store.start();
    expect(store.terminalFontSize).toBe(13);
  });

  it('setTerminalFontSize updates state, persists, and clamps to bounds', () => {
    const storage = memStorage([mac]);
    const settings = new SettingsStore(storage);
    const aggregator = new WorkspaceAggregator();
    const manager = new ConnectionManager({
      secureSocketFactory: () => () => ({ send: () => undefined, close: () => undefined, onMessage: () => undefined, onOpen: () => undefined, onClose: () => undefined }),
      aggregator,
      onMessage: () => undefined,
      onStatus: () => undefined,
      schedule: () => undefined,
    });
    const store = new TarfaStore({ settings, manager, aggregator, ...prompts });
    store.start();
    store.setTerminalFontSize(18);
    expect(store.terminalFontSize).toBe(18);
    expect(new SettingsStore(storage).terminalFontSize()).toBe(18);
    store.setTerminalFontSize(100);
    expect(store.terminalFontSize).toBe(24);
    store.setTerminalFontSize(2);
    expect(store.terminalFontSize).toBe(8);
  });
});

describe('TarfaStore dictation', () => {
  function build(transcript: string, transcriber: { transcribe: () => Promise<string> } = { transcribe: () => Promise.resolve(transcript) }) {
    const sent: string[] = [];
    const aggregator = new WorkspaceAggregator();
    const settings = new SettingsStore(memStorage([mac]));
    const manager = new ConnectionManager({
      secureSocketFactory: () => () => ({
        send: (d) => void sent.push(d),
        close: () => undefined,
        onMessage: () => undefined,
        onOpen: () => undefined,
        onClose: () => undefined,
      }),
      aggregator,
      onMessage: () => undefined,
      onStatus: () => undefined,
      schedule: () => undefined,
    });
    const recorder = {
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(new Blob(['x'], { type: 'audio/webm' })),
      discard: () => undefined,
    };
    const store = new TarfaStore({ settings, manager, aggregator, recorder, transcriber, ...prompts });
    store.start();
    const ws = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
    store.open(ws);
    return { store, sent };
  }

  it('starts idle', () => {
    expect(build('').store.dictationState).toBe('idle');
  });

  it('records on the first toggle and inserts the transcript on the second', async () => {
    const { store, sent } = build('hello there');
    await store.toggleDictation();
    expect(store.dictationState).toBe('recording');
    await store.toggleDictation();
    expect(store.dictationState).toBe('idle');
    const parsed = sent.map((s) => JSON.parse(s));
    expect(parsed).toContainEqual({
      type: 'input',
      workspaceId: 'perch-a',
      data: Buffer.from('hello there', 'utf8').toString('base64'),
    });
  });

  it('tells the view before inserting a transcript', async () => {
    const { store } = build('hello there');
    let injected = 0;
    store.onInjectedInput = () => injected++;
    await store.toggleDictation();
    await store.toggleDictation();
    expect(injected).toBe(1);
  });

  it('does not insert an empty transcript', async () => {
    const { store, sent } = build('  ');
    await store.toggleDictation();
    await store.toggleDictation();
    const parsed = sent.map((s) => JSON.parse(s));
    expect(parsed.some((m) => m.type === 'input')).toBe(false);
  });

  it('surfaces a failed transcription and clears it on dismiss', async () => {
    const { store } = build('', { transcribe: () => Promise.reject(new Error('ElevenLabs quota exceeded')) });
    await store.toggleDictation();
    await store.toggleDictation();
    expect(store.dictationState).toBe('error');
    expect(store.dictationError).toBe('ElevenLabs quota exceeded');
    store.dismissDictationError();
    expect(store.dictationState).toBe('idle');
    expect(store.dictationError).toBeNull();
  });
});

describe('TarfaStore update prompt', () => {
  it('starts with no update pending', () => {
    const { store } = build();
    expect(store.updateReady).toBe(false);
    expect(store.incomingBuildLabel).toBeNull();
  });

  it('notifyUpdateAvailable surfaces the incoming label', () => {
    const { store } = build();
    store.notifyUpdateAvailable('feat-x');
    expect(store.updateReady).toBe(true);
    expect(store.incomingBuildLabel).toBe('feat-x');
  });

  it('applyUpdate invokes the injected updater', () => {
    let applied = 0;
    const { store } = build([], () => { applied += 1; });
    store.applyUpdate();
    expect(applied).toBe(1);
  });

  it('setWorkspaceStatus sends setStatus for the active workspace and reflects the synced status', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    const ws = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
    store.open(ws);

    store.setWorkspaceStatus('blocked');
    const sent = () => sockets['wss://mac']!.sent.map((s) => JSON.parse(s));
    expect(sent()).toContainEqual({ type: 'setStatus', workspaceId: 'perch-a', status: 'blocked' });

    // The agent echoes the synced workspace; the active view must reflect the new status so
    // the header picker shows it.
    sockets['wss://mac']!.deliver({ type: 'workspaceUpdated', workspace: { ...ws, status: 'blocked' } });
    expect(store.active?.status).toBe('blocked');
  });

  it('sends the Waiting pick as setStatus working with waiting, and offers it only to an agent that names setWaiting', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    expect(store.supportsWaiting('mac')).toBe(false);
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true, agent: { protocol: 1, features: ['setWaiting'] } });
    expect(store.supportsWaiting('mac')).toBe(true);
    const ws = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
    store.open(ws);

    store.setWorkspaceStatus('waiting');
    const sent = sockets['wss://mac']!.sent.map((s) => JSON.parse(s));
    expect(sent).toContainEqual({ type: 'setStatus', workspaceId: 'perch-a', status: 'working', waiting: true });
  });

  it('setWorkspaceUrgent sends setUrgent for the active workspace and reflects the synced flag', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    const ws = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
    store.open(ws);

    store.setWorkspaceUrgent(true);
    const sent = () => sockets['wss://mac']!.sent.map((s) => JSON.parse(s));
    expect(sent()).toContainEqual({ type: 'setUrgent', workspaceId: 'perch-a', urgent: true });

    // The agent echoes the synced workspace; the active view must reflect the pin so the
    // drawer toggle shows it as on.
    sockets['wss://mac']!.deliver({ type: 'workspaceUpdated', workspace: { ...ws, urgent: true } });
    expect(store.active?.urgent).toBe(true);
  });

  it('setWorkspaceStage sends setStage for the active workspace, offered only to an agent with stages', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    store.setStagesView(true);
    expect(store.supportsStages('mac')).toBe(false);
    store.setAgent('mac', { features: ['stages'] });
    expect(store.supportsStages('mac')).toBe(true);
    store.open({ machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' });
    store.setWorkspaceStage('In review');
    const sent = sockets['wss://mac']!.sent.map((s) => JSON.parse(s));
    expect(sent).toContainEqual({ type: 'setStage', workspaceId: 'perch-a', stage: 'In review' });
  });

  const openWs = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };

  it('re-attaches the active terminal after its machine drops and reconnects', () => {
    const { store } = build([mac]);
    store.start();
    store.open(openWs);
    let reattached = 0;
    store.onReattach = () => (reattached += 1);
    store.setStatus('mac', 'offline');
    store.setStatus('mac', 'connecting');
    store.setStatus('mac', 'online');
    expect(reattached).toBe(1);
  });

  // Rewriting an entry (an address adopted in the background) rebuilds its connection with no
  // `offline` in between: the old session is gone all the same.
  it('re-attaches the active terminal after its connection is rebuilt from online', () => {
    const { store } = build([mac]);
    store.start();
    store.open(openWs);
    let reattached = 0;
    store.onReattach = () => (reattached += 1);
    store.setStatus('mac', 'connecting');
    store.setStatus('mac', 'online');
    store.setStatus('mac', 'connecting');
    store.setStatus('mac', 'online');
    expect(reattached).toBe(1);
  });

  // Re-attaching would evict whichever device took the workspace over, with no tap here.
  it('does not re-attach a terminal that another device took over', () => {
    const { store } = build([mac]);
    store.start();
    store.open(openWs);
    store.handleMessage('mac', { type: 'detached', workspaceId: 'perch-a', reason: 'opened-elsewhere' });
    let reattached = 0;
    store.onReattach = () => (reattached += 1);
    store.setStatus('mac', 'offline');
    store.setStatus('mac', 'online');
    expect(reattached).toBe(0);
    expect(store.terminalState).toBe('moved');
  });

  it('re-attaches after a drop once the terminal was taken back', () => {
    const { store } = build([mac]);
    store.start();
    store.open(openWs);
    store.handleMessage('mac', { type: 'detached', workspaceId: 'perch-a', reason: 'opened-elsewhere' });
    store.setStatus('mac', 'offline');
    store.setStatus('mac', 'online');
    store.takeOver(80, 24);
    let reattached = 0;
    store.onReattach = () => (reattached += 1);
    store.setStatus('mac', 'offline');
    store.setStatus('mac', 'online');
    expect(reattached).toBe(1);
  });

  it('re-attaches the active terminal on returning to the foreground', () => {
    const { store } = build([mac]);
    store.start();
    store.open(openWs);
    let reattached = 0;
    store.onReattach = () => (reattached += 1);
    store.returnToForeground();
    expect(reattached).toBe(1);
  });

  it('does not re-attach on returning to the foreground a terminal another device took over', () => {
    const { store } = build([mac]);
    store.start();
    store.open(openWs);
    store.handleMessage('mac', { type: 'detached', workspaceId: 'perch-a', reason: 'opened-elsewhere' });
    let reattached = 0;
    store.onReattach = () => (reattached += 1);
    store.returnToForeground();
    expect(reattached).toBe(0);
  });

  it('does not re-attach when a machine first reaches online (no prior drop)', () => {
    const { store } = build([mac]);
    store.start();
    store.open(openWs);
    let reattached = 0;
    store.onReattach = () => (reattached += 1);
    store.setStatus('mac', 'connecting');
    store.setStatus('mac', 'online');
    expect(reattached).toBe(0);
  });

  it('does not re-attach when the recovered machine is not the active one', () => {
    const { store } = build([mac]);
    store.start();
    store.open(openWs);
    let reattached = 0;
    store.onReattach = () => (reattached += 1);
    store.setStatus('other', 'offline');
    store.setStatus('other', 'online');
    expect(reattached).toBe(0);
  });

  it('checkActiveLiveness probes the active machine connection', () => {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    store.open(openWs);
    store.checkActiveLiveness();
    const sent = sockets['wss://mac']!.sent.map((s) => JSON.parse(s));
    expect(sent).toContainEqual({ type: 'ping' });
  });
});

describe('TarfaStore browser view', () => {
  function connected() {
    const { store, sockets } = build([mac]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    return { store, sockets };
  }

  it('stores browser sessions under the connection id despite a mismatched agent machineId', () => {
    const { store, sockets } = connected();
    // The agent self-reports a different machine id; routing must key on the connection id.
    sockets['wss://mac']!.deliver({
      type: 'workspaces',
      workspaces: [
        { machineId: 'agent-mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' },
      ],
    });
    sockets['wss://mac']!.deliver({ type: 'browserSessions', sessions: [{ name: 'perch-a' }, { name: 'github' }] });
    expect(store.browserSessions['mac']).toEqual([{ name: 'perch-a' }, { name: 'github' }]);
    const ws = store.workspaces[0]!;
    expect(ws.machineId).toBe('mac');
    expect(store.browserSessionsFor(ws)).toEqual(['perch-a']);
  });

  it('flags browser support only once a browserSessions message arrives (even empty)', () => {
    const { store, sockets } = connected();
    expect(store.supportsBrowser('mac')).toBe(false);
    sockets['wss://mac']!.deliver({ type: 'browserSessions', sessions: [] });
    expect(store.supportsBrowser('mac')).toBe(true);
    expect(store.browserSessionsFor({ machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' })).toEqual([]);
  });

  it('startBrowser sends on the chosen connection only', () => {
    const { store, sockets } = build([mac, { ...mac, id: 'mini', name: 'Mini', addresses: ['wss://mini'] }]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mini']!.open();
    store.startBrowser('mini', 'perch-z');
    expect(sockets['wss://mini']!.sent.map((s) => JSON.parse(s))).toContainEqual({ type: 'startBrowser', workspaceId: 'perch-z' });
    expect(sockets['wss://mac']!.sent.map((s) => JSON.parse(s)).some((m) => m.type === 'startBrowser')).toBe(false);
  });

  it('lists unattached sessions per connection', () => {
    const { store, sockets } = connected();
    sockets['wss://mac']!.deliver({
      type: 'workspaces',
      workspaces: [
        { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' },
      ],
    });
    sockets['wss://mac']!.deliver({ type: 'browserSessions', sessions: [{ name: 'perch-a' }, { name: 'github' }] });
    expect(store.unattachedBrowserSessions()).toEqual([{ connectionId: 'mac', name: 'github' }]);
  });

  it('openBrowserView targets a session and closeBrowserView returns to the previous view', () => {
    const { store } = connected();
    store.openBrowserView('mac', 'github');
    expect(store.view).toBe('browserView');
    expect(store.browserTarget).toEqual({ connectionId: 'mac', session: 'github' });
    store.closeBrowserView();
    expect(store.view).toBe('list');
    expect(store.browserTarget).toBeNull();

    // From an open terminal, closing returns to the terminal.
    store.open({ machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' });
    store.openBrowserView('mac', 'perch-a');
    store.closeBrowserView();
    expect(store.view).toBe('terminal');
  });


  it('openBrowserStream returns null without an open target', () => {
    const { store } = connected();
    expect(store.openBrowserStream({ onFrame: () => undefined, onUrl: () => undefined, onState: () => undefined })).toBeNull();
  });

  it('browserSessionClosed re-lists the target connection and leaves the view', () => {
    const { store, sockets } = connected();
    store.openBrowserView('mac', 'perch-a');
    sockets['wss://mac']!.sent.length = 0;
    store.browserSessionClosed();
    expect(sockets['wss://mac']!.sent.map((s) => JSON.parse(s))).toContainEqual({ type: 'list' });
    expect(store.view).toBe('list');
    expect(store.browserTarget).toBeNull();
  });
});

const mini = { id: 'mini', name: 'Mini', addresses: ['wss://mini'], agentKey };

describe('TarfaStore home view', () => {
  it('prompts to add a machine when none are configured, with no grace timer', () => {
    const timer = manualTimer();
    const { store } = build([], undefined, timer.startTimer);
    store.start();
    expect(store.homeView).toBe('add-machine');
    expect(timer.pending()).toBe(0);
  });

  it('ignores an entry with no agent key, even one switched on: no socket, no grace timer, no alarm', () => {
    const timer = manualTimer();
    const { store, sockets } = build([{ id: 'old', name: 'Old', addresses: ['wss://old'], enabled: true }], undefined, timer.startTimer);
    store.start();
    expect(sockets).toEqual({});
    expect(store.homeView).toBe('add-machine');
    expect(timer.pending()).toBe(0);
    store.reconnectAll(true);
    expect(sockets).toEqual({});
    expect(store.homeView).toBe('add-machine');
  });

  it('counts only the connectable machines beside an entry with no agent key', () => {
    const timer = manualTimer();
    const { store, aggregator } = build([{ id: 'old', name: 'Old', addresses: ['wss://old'] }, mac], undefined, timer.startTimer);
    store.start();
    store.setStatus('mac', 'online');
    aggregator.apply('mac', { type: 'workspaces', workspaces: [] });
    expect(store.homeView).toBe('create');
  });

  it('arms the grace timer and shows connecting while no machine is online', () => {
    const timer = manualTimer();
    const { store } = build([mac], undefined, timer.startTimer);
    store.start();
    expect(store.homeView).toBe('connecting');
    expect(timer.pending()).toBe(1);
  });

  it('shows unreachable once the grace period elapses with nothing online', () => {
    const timer = manualTimer();
    const { store } = build([mac], undefined, timer.startTimer);
    store.start();
    timer.fireAll();
    expect(store.homeView).toBe('unreachable');
  });

  it('a machine coming online cancels grace but keeps the loader until its workspace list arrives', () => {
    const timer = manualTimer();
    const { store, aggregator } = build([mac], undefined, timer.startTimer);
    store.start();
    store.setStatus('mac', 'online');
    expect(timer.pending()).toBe(0);
    expect(store.homeView).toBe('connecting');
    aggregator.apply('mac', { type: 'workspaces', workspaces: [] });
    expect(store.homeView).toBe('create');
  });

  it('keeps the loader until every online machine has answered, not just the first', () => {
    const timer = manualTimer();
    const { store, aggregator } = build([mac, mini], undefined, timer.startTimer);
    store.start();
    store.setStatus('mac', 'online');
    store.setStatus('mini', 'online');
    aggregator.apply('mac', { type: 'workspaces', workspaces: [] });
    expect(store.homeView).toBe('connecting');
    aggregator.apply('mini', { type: 'workspaces', workspaces: [] });
    expect(store.homeView).toBe('create');
  });

  it('shows the loader again, not the create prompt, when a machine reconnects before re-listing', () => {
    const timer = manualTimer();
    const { store, aggregator } = build([mac], undefined, timer.startTimer);
    store.start();
    store.setStatus('mac', 'online');
    aggregator.apply('mac', { type: 'workspaces', workspaces: [] });
    aggregator.setMachineOffline('mac');
    store.setStatus('mac', 'offline');
    store.setStatus('mac', 'online');
    expect(store.homeView).toBe('connecting');
  });

  it('shows reconnecting after a machine drops, then falls through to unreachable after the long grace', () => {
    const timer = manualTimer();
    const { store } = build([mac], undefined, timer.startTimer);
    store.start();
    store.setStatus('mac', 'online');
    store.setStatus('mac', 'offline');
    // Known-reachable this session → a calm "Reconnecting…" within the (longer) grace window.
    expect(store.homeView).toBe('reconnecting');
    // …but a genuine extended outage must still surface the actionable "Can't reach" screen,
    // not an eternal spinner. The long reconnect grace elapsing does exactly that.
    timer.fireAll();
    expect(store.homeView).toBe('unreachable');
  });

  it('shows a final refusal at once, not "Reconnecting…", for a machine that was online', () => {
    const timer = manualTimer();
    const { store } = build([mac], undefined, timer.startTimer);
    store.start();
    store.setStatus('mac', 'online');
    store.setStatus('mac', 'offline');
    store.setConnectionError('mac', { message: 'This phone was revoked on mac', code: 4003, at: 1000, refused: true, final: true });
    expect(store.homeView).toBe('unreachable');
    expect(store.refusals).toEqual([{ id: 'mac', message: 'This phone was revoked on mac' }]);
  });

  it('keeps "Reconnecting…" for a refusal that is retried', () => {
    const timer = manualTimer();
    const { store } = build([mac], undefined, timer.startTimer);
    store.start();
    store.setStatus('mac', 'online');
    store.setStatus('mac', 'offline');
    store.setConnectionError('mac', { message: 'mac refused this phone (busy)', code: 4503, at: 1000, refused: true, retryInMs: 1000 });
    expect(store.homeView).toBe('reconnecting');
  });

  it('reconnectAll only reconnects enabled machines that are not online', () => {
    const timer = manualTimer();
    const { store, manager } = build([mac, mini], undefined, timer.startTimer);
    store.start();
    store.setStatus('mac', 'online');
    store.setStatus('mini', 'offline');
    const spy = vi.spyOn(manager, 'reconnect');
    store.reconnectAll();
    expect(spy.mock.calls.map((c) => c[0])).toEqual(['mini']);
  });

  // An attempt left in flight while the app was backgrounded fails right after it returns, and
  // would otherwise wait the backoff it built up in the background (up to 10s).
  it('reconnectAll resets the backoff of a connecting machine without aborting it', () => {
    const timer = manualTimer();
    const { store, manager } = build([mac, mini], undefined, timer.startTimer);
    store.start();
    store.setStatus('mac', 'connecting');
    store.setStatus('mini', 'online');
    const reconnect = vi.spyOn(manager, 'reconnect');
    const reset = vi.spyOn(manager, 'resetBackoff');
    store.reconnectAll();
    expect(reconnect).not.toHaveBeenCalled();
    expect(reset.mock.calls.map((c) => c[0])).toEqual(['mac']);
  });

  it('reconnectAll resets grace so the unreachable screen returns to connecting', () => {
    const timer = manualTimer();
    const { store, manager } = build([mac], undefined, timer.startTimer);
    store.start();
    timer.fireAll();
    expect(store.homeView).toBe('unreachable');
    store.setStatus('mac', 'offline'); // idling between backoff attempts → reconnectable
    const spy = vi.spyOn(manager, 'reconnect');
    store.reconnectAll();
    expect(spy).toHaveBeenCalledWith('mac');
    expect(store.homeView).toBe('connecting');
    expect(timer.pending()).toBe(1);
  });
});

describe('TarfaStore connection logging', () => {
  function fakeLog() {
    const pushed: { machineId: string | null; kind: string; extra?: { code?: number; reason?: string } }[] = [];
    // A flush starts by reading the machine's pending events, so those reads are the flushes.
    const flushed: string[] = [];
    const connectionLog = {
      push(machineId: string | null, kind: string, extra?: { code?: number; reason?: string }) {
        pushed.push({ machineId, kind, extra });
        return { sess: 'x', seq: 0, t: 0, kind, online: true, vis: 'visible' };
      },
      pendingFor: (machineId: string) => (flushed.push(machineId), []),
      markFlushed: () => undefined,
      snapshot: () => [],
    };
    return { connectionLog, pushed, flushed };
  }

  it('records a connect event on connecting, and an online event that flushes the machine', () => {
    const lg = fakeLog();
    const { store } = build([mac], undefined, undefined, lg);
    store.start();
    store.setStatus('mac', 'connecting');
    store.setStatus('mac', 'online');
    expect(lg.pushed).toEqual([
      { machineId: 'mac', kind: 'connect', extra: undefined },
      { machineId: 'mac', kind: 'online', extra: undefined },
    ]);
    expect(lg.flushed).toEqual(['mac']);
  });

  it('records a close event carrying the diagnostic code and reason', () => {
    const lg = fakeLog();
    const { store } = build([mac], undefined, undefined, lg);
    store.start();
    store.setConnectionError('mac', { message: 'opened then dropped', code: 1006, at: 1 });
    expect(lg.pushed).toEqual([{ machineId: 'mac', kind: 'close', extra: { code: 1006, reason: 'opened then dropped' } }]);
  });

  it('records which failed attempt a close was, and the backoff before the next', () => {
    const lg = fakeLog();
    const { store } = build([mac], undefined, undefined, lg);
    store.start();
    store.setConnectionError('mac', { message: 'connection timed out', code: 1000, at: 1, attempt: 2, retryInMs: 500 });
    expect(lg.pushed).toEqual([{ machineId: 'mac', kind: 'close', extra: { code: 1000, reason: 'connection timed out [attempt 2, retry in 500ms]' } }]);
  });

  it('records how long after launch the first connect began, once', () => {
    const lg = fakeLog();
    const { store } = build([mac], undefined, undefined, { ...lg, sinceLaunch: () => 412.6 });
    store.start();
    store.start();
    expect(lg.pushed.filter((e) => e.kind === 'boot')).toEqual([{ machineId: null, kind: 'boot', extra: { reason: '413ms' } }]);
  });

  it('records a phase of a connect with its detail', () => {
    const lg = fakeLog();
    const { store } = build([mac], undefined, undefined, lg);
    store.start();
    store.logPhase('mac', 'address', 'wss://box.example/abu');
    expect(lg.pushed).toEqual([{ machineId: 'mac', kind: 'address', extra: { reason: 'wss://box.example/abu' } }]);
  });

  it('logConnectivity records an app-global event and flushes online machines only', () => {
    const lg = fakeLog();
    const { store } = build([mac, mini], undefined, undefined, lg);
    store.start();
    store.setStatus('mac', 'online');
    lg.flushed.length = 0; // ignore the flush from going online
    store.logConnectivity('hidden');
    expect(lg.pushed.at(-1)).toEqual({ machineId: null, kind: 'hidden', extra: undefined });
    expect(lg.flushed).toEqual(['mac']);
  });

  it('records a manual-reconnect event when the Reconnect button is used', () => {
    const lg = fakeLog();
    const { store } = build([mac], undefined, undefined, lg);
    store.start();
    store.reconnectMachine('mac');
    expect(lg.pushed).toContainEqual({ machineId: 'mac', kind: 'manual-reconnect', extra: undefined });
  });

  it('records an auto-reconnect event per machine reconnected by reconnectAll', () => {
    const lg = fakeLog();
    const { store } = build([mac], undefined, undefined, lg);
    store.start();
    store.setStatus('mac', 'offline'); // idle-offline → reconnectAll targets it
    store.reconnectAll();
    expect(lg.pushed).toContainEqual({ machineId: 'mac', kind: 'auto-reconnect', extra: undefined });
  });

  it('reconnectAll(true) records a manual-reconnect (the home Reconnect button)', () => {
    const lg = fakeLog();
    const { store } = build([mac], undefined, undefined, lg);
    store.start();
    store.setStatus('mac', 'offline');
    store.reconnectAll(true);
    expect(lg.pushed).toContainEqual({ machineId: 'mac', kind: 'manual-reconnect', extra: undefined });
  });
});

describe('TarfaStore reconnect UX', () => {
  it('reconnectAll leaves a machine that is already connecting alone (no interrupt)', () => {
    const { store, manager } = build([mac]);
    store.start();
    store.setStatus('mac', 'connecting');
    const spy = vi.spyOn(manager, 'reconnect');
    store.reconnectAll();
    expect(spy).not.toHaveBeenCalled();
  });

  it('reconnectAll still reconnects an offline machine', () => {
    const { store, manager } = build([mac]);
    store.start();
    store.setStatus('mac', 'offline');
    const spy = vi.spyOn(manager, 'reconnect');
    store.reconnectAll();
    expect(spy).toHaveBeenCalledWith('mac');
  });

  it('shows the reconnecting home view while a machine that had connected is briefly down', () => {
    const { store } = build([mac]);
    store.start();
    store.setStatus('mac', 'online'); // now known-reachable this session
    store.setStatus('mac', 'offline'); // within the reconnect grace window
    expect(store.homeView).toBe('reconnecting');
  });

  it('shows unreachable (not reconnecting) for a machine that never connected', () => {
    const { store } = build([mac]);
    store.start();
    store.setStatus('mac', 'connecting');
    store.setStatus('mac', 'offline');
    store.graceElapsed = true;
    expect(store.homeView).toBe('unreachable');
  });
});

describe('TarfaStore machines carry the side channels inside the session', () => {
  const key = 'A'.repeat(42) + 'Q';
  const keyedMac = { ...mac, addresses: ['wss://box.example/abu'], agentKey: key };
  const ws = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/home/u/proj', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
  const settle = () => new Promise((r) => setTimeout(r, 0));

  function buildKeyed(extra: Partial<ConstructorParameters<typeof TarfaStore>[0]> = {}) {
    const sent: Array<Record<string, unknown>> = [];
    let deliver: (m: unknown) => void = () => undefined;
    let open: () => void = () => undefined;
    const socketFactory = () => {
      const socket: Socket = {
        send: (d) => sent.push(JSON.parse(d) as Record<string, unknown>),
        close: () => undefined,
        onMessage: (cb) => void (deliver = (m) => cb(JSON.stringify(m))),
        onOpen: (cb) => void (open = cb),
        onClose: () => undefined,
      };
      return socket;
    };
    const aggregator = new WorkspaceAggregator();
    const settings = new SettingsStore(memStorage([keyedMac]));
    const manager = new ConnectionManager({
      secureSocketFactory: () => socketFactory,
      aggregator,
      onMessage: (id, m) => store.handleMessage(id, m),
      onStatus: (id, s) => store.setStatus(id, s),
      schedule: () => undefined,
    });
    const store = new TarfaStore({ settings, manager, aggregator, ...prompts, ...extra });
    store.start();
    open();
    deliver({ type: 'authResult', ok: true });
    const bySent = (type: string) => sent.filter((m) => m.type === type);
    return { store, sent, deliver, bySent, settings };
  }

  describe('recently ended workspaces', () => {
    const row = { id: 'perch-9', name: 'Fix login', projectPath: '/p/app', endedAt: 5, resumable: true };
    const parked = { id: 'perch-9', machineId: 'm', name: 'Fix login', projectPath: '/p/app', command: 'claude', createdAt: 1, lastActivityAt: 1, status: 'parked' };

    it('asks only an agent that names the feature, and again when a workspace closes', () => {
      const { store, deliver, bySent } = buildKeyed();
      store.setAgent('mac', { features: ['lastReply'] });
      deliver({ type: 'closed', workspaceId: 'perch-1' });
      expect(bySent('listEnded')).toEqual([]);
      store.setAgent('mac', { features: ['endedWorkspaces'] });
      expect(bySent('listEnded')).toHaveLength(1);
      deliver({ type: 'closed', workspaceId: 'perch-1' });
      expect(bySent('listEnded')).toHaveLength(2);
    });

    it("keeps each machine's list as the agent last sent it, and drops it when the session ends", () => {
      const { store, deliver } = buildKeyed();
      store.setAgent('mac', { features: ['endedWorkspaces'] });
      deliver({ type: 'ended', workspaces: [row] });
      expect(store.ended).toEqual({ mac: [row] });
      deliver({ type: 'ended', workspaces: [] });
      expect(store.ended).toEqual({ mac: [] });
      deliver({ type: 'ended', workspaces: [row] });
      store.setStatus('mac', 'offline');
      expect(store.ended).toEqual({});
    });

    it('resumes one and opens it once it is listed back', () => {
      const { store, deliver, bySent } = buildKeyed();
      store.setAgent('mac', { features: ['endedWorkspaces'] });
      store.resumeEnded('mac', 'perch-9');
      expect(bySent('resumeEnded')).toEqual([{ type: 'resumeEnded', workspaceId: 'perch-9' }]);
      expect(store.view).toBe('list');
      deliver({ type: 'workspaceUpdated', workspace: parked });
      expect(store.view).toBe('terminal');
      expect(store.active).toMatchObject({ machineId: 'mac', id: 'perch-9' });
    });

    it('opens nothing when the agent refuses the resume', () => {
      const { store, deliver } = buildKeyed();
      store.setAgent('mac', { features: ['endedWorkspaces'] });
      store.resumeEnded('mac', 'perch-9');
      deliver({ type: 'error', code: 'not-resumable', message: "this workspace's conversation cannot be resumed" });
      deliver({ type: 'workspaceUpdated', workspace: parked });
      expect(store.view).toBe('list');
      expect(store.actionError).toBeTruthy();
    });
  });

  describe('reading the last reply aloud', () => {
    function fakeSpeech() {
      const spoken: string[] = [];
      const langs: string[] = [];
      const rates: number[] = [];
      let cancels = 0;
      return {
        spoken,
        langs,
        rates,
        get cancels() {
          return cancels;
        },
        port: {
          speak: (text: string, voice: { lang: string; rate: number }) => void (spoken.push(text), langs.push(voice.lang), rates.push(voice.rate)),
          cancel: () => void cancels++,
          unlock: () => undefined,
        },
      };
    }
    function withTimer() {
      const timers: Array<() => void> = [];
      return { timers, startTimer: (fn: () => void) => (timers.push(fn), () => undefined) };
    }

    it('is offered only for a machine whose agent names the feature, on a phone with a voice', () => {
      const speech = fakeSpeech();
      const { store } = buildKeyed({ speech: speech.port });
      store.open(ws);
      expect(store.canReadAloud).toBe(false);
      store.setAgent('mac', { features: ['lastReply'] });
      expect(store.canReadAloud).toBe(true);
      const { store: voiceless } = buildKeyed();
      voiceless.open(ws);
      voiceless.setAgent('mac', { features: ['lastReply'] });
      expect(voiceless.canReadAloud).toBe(false);
    });

    it('offers a call only to Claude outside a box, on a machine that names it', () => {
      const callAudio = { mic: { start: async () => undefined, stop: () => undefined, prefersSpeaker: async () => null, useSpeaker: async () => undefined }, player: { open: () => undefined, play: () => undefined, close: () => undefined } };
      const { store } = buildKeyed({ callAudio });
      store.open(ws);
      expect(store.canCall).toBe(false);
      store.setAgent('mac', { features: ['voiceCall'] });
      expect(store.canCall).toBe(true);
      store.open({ ...ws, box: 'b' });
      expect(store.canCall).toBe(false);
      store.open({ ...ws, command: 'codex' });
      expect(store.canCall).toBe(false);
    });

    it('hangs up before leaving, switching or closing the workspace, and when the machine drops', async () => {
      for (const leave of ['back', 'open', 'closeActive', 'offline'] as const) {
        const stop = vi.fn();
        const callAudio = { mic: { start: async () => undefined, stop, prefersSpeaker: async () => null, useSpeaker: async () => undefined }, player: { open: () => undefined, play: () => undefined, close: () => undefined } };
        const { store, sent } = buildKeyed({ callAudio });
        store.open(ws);
        store.setAgent('mac', { features: ['voiceCall'] });
        store.startCall();
        await Promise.resolve();
        await Promise.resolve();
        expect(store.call?.state).toBe('connecting');
        if (leave === 'open') store.open({ ...ws, id: 'perch-b' });
        else if (leave === 'offline') store.setStatus('mac', 'offline');
        else store[leave]();
        expect(store.call).toBeNull();
        expect(stop).toHaveBeenCalledOnce();
        const types = sent.map((m) => m.type).filter((t) => t === 'callStart' || t === 'callEnd' || t === 'detach' || t === 'close');
        expect(types).toEqual({ back: ['callStart', 'callEnd', 'detach'], open: ['callStart', 'callEnd'], closeActive: ['callStart', 'callEnd', 'close'], offline: ['callStart'] }[leave]);
      }
    });

    it('asks the agent for the reply and reads it', () => {
      const speech = fakeSpeech();
      const { store, deliver, bySent } = buildKeyed({ speech: speech.port });
      store.open(ws);
      store.setAgent('mac', { features: ['lastReply'] });
      store.startReadAloud();
      expect(bySent('lastReply')).toEqual([{ type: 'lastReply', workspaceId: 'perch-a' }]);
      deliver({ type: 'lastReply', workspaceId: 'perch-a', text: 'Done. All green.' });
      expect(speech.spoken).toEqual(['Done.', 'All green.']);
      expect(store.readAloud?.state).toBe('playing');
    });

    it('says there is nothing to read when the agent holds no reply', () => {
      const speech = fakeSpeech();
      const { store, deliver } = buildKeyed({ speech: speech.port });
      store.open(ws);
      store.setAgent('mac', { features: ['lastReply'] });
      store.startReadAloud();
      deliver({ type: 'lastReply', workspaceId: 'perch-a', text: null });
      expect(store.readAloud).toBeNull();
      expect(store.readAloudNotice).toBeTruthy();
      store.dismissReadAloudNotice();
      expect(store.readAloudNotice).toBeNull();
    });

    it('ignores a reply for another workspace', () => {
      const speech = fakeSpeech();
      const { store, deliver } = buildKeyed({ speech: speech.port });
      store.open(ws);
      store.setAgent('mac', { features: ['lastReply'] });
      store.startReadAloud();
      deliver({ type: 'lastReply', workspaceId: 'perch-b', text: 'Elsewhere.' });
      expect(speech.spoken).toEqual([]);
    });

    it('gives up when the agent never answers', () => {
      const speech = fakeSpeech();
      const timer = withTimer();
      const { store, deliver } = buildKeyed({ speech: speech.port, startTimer: timer.startTimer });
      store.open(ws);
      store.setAgent('mac', { features: ['lastReply'] });
      store.startReadAloud();
      timer.timers.at(-1)!();
      expect(store.readAloudNotice).toBeTruthy();
      deliver({ type: 'lastReply', workspaceId: 'perch-a', text: 'Too late.' });
      expect(speech.spoken).toEqual([]);
    });

    it('closes the player and says so when the voice stays silent', () => {
      const speech = fakeSpeech();
      const timer = withTimer();
      const { store, deliver } = buildKeyed({ speech: speech.port, startTimer: timer.startTimer });
      store.open(ws);
      store.setAgent('mac', { features: ['lastReply'] });
      store.startReadAloud();
      deliver({ type: 'lastReply', workspaceId: 'perch-a', text: 'Silence.' });
      timer.timers.at(-1)!();
      expect(store.readAloud).toBeNull();
      expect(store.readAloudNotice).toContain('did not start');
      expect(store.readAloudVoiceHelp).toBe('silent');
      store.dismissReadAloudNotice();
      expect(store.readAloudVoiceHelp).toBe(null);
    });

    it('tells a voice that failed from one that stayed silent', () => {
      let fail: ((code: string) => void) | undefined;
      const port = {
        speak: (_t: string, _v: unknown, on: { error: (code: string) => void }) => void (fail ??= on.error),
        cancel: () => undefined,
        unlock: () => undefined,
      };
      const { store, deliver } = buildKeyed({ speech: port });
      store.open(ws);
      store.setAgent('mac', { features: ['lastReply'] });
      store.startReadAloud();
      deliver({ type: 'lastReply', workspaceId: 'perch-a', text: 'Broken.' });
      fail!('synthesis-failed');
      expect(store.readAloudNotice).toContain('synthesis-failed');
      expect(store.readAloudVoiceHelp).toBe('failed');
    });

    // Only `synthesis-failed` was seen from a lost engine; a missing voice wants the install.
    it('offers the install steps for any other voice error', () => {
      let fail: ((code: string) => void) | undefined;
      const port = {
        speak: (_t: string, _v: unknown, on: { error: (code: string) => void }) => void (fail ??= on.error),
        cancel: () => undefined,
        unlock: () => undefined,
      };
      const { store, deliver } = buildKeyed({ speech: port });
      store.open(ws);
      store.setAgent('mac', { features: ['lastReply'] });
      store.startReadAloud();
      deliver({ type: 'lastReply', workspaceId: 'perch-a', text: 'Broken.' });
      fail!('language-unavailable');
      expect(store.readAloudVoiceHelp).toBe('silent');
    });

    it('offers no voice help for a reply that is missing', () => {
      const speech = fakeSpeech();
      const { store, deliver } = buildKeyed({ speech: speech.port });
      store.open(ws);
      store.setAgent('mac', { features: ['lastReply'] });
      store.startReadAloud();
      deliver({ type: 'lastReply', workspaceId: 'perch-a', text: null });
      expect(store.readAloudNotice).toBeTruthy();
      expect(store.readAloudVoiceHelp).toBe(null);
    });

    it('reads at the chosen speed and keeps it', () => {
      const speech = fakeSpeech();
      const { store, deliver } = buildKeyed({ speech: speech.port });
      store.open(ws);
      store.setAgent('mac', { features: ['lastReply'] });
      store.setReadAloudRate(1.5);
      store.startReadAloud();
      deliver({ type: 'lastReply', workspaceId: 'perch-a', text: 'Faster.' });
      expect(speech.rates).toEqual([1.5]);
      expect(store.readAloudRate).toBe(1.5);
    });

    it('is not offered in a workspace that does not run Claude', () => {
      const speech = fakeSpeech();
      const { store } = buildKeyed({ speech: speech.port });
      store.open({ ...ws, command: 'bash' });
      store.setAgent('mac', { features: ['lastReply'] });
      expect(store.canReadAloud).toBe(false);
    });

    describe('with ElevenLabs', () => {
      function fakeElevenLabs() {
        const requests: Array<{ text: string; key: string; voiceId: string; lang: string; resolve: (b: Blob) => void; reject: (e: unknown) => void }> = [];
        const audio = {
          unlocks: 0,
          events: null as null | { ready: (d: number) => void; end: () => void; error: () => void },
          load(_clip: Blob, events: { ready: (d: number) => void; end: () => void; error: () => void }) {
            this.events = events;
          },
          play: () => undefined,
          pause: () => undefined,
          seek: () => undefined,
          time: () => 0,
          setRate: () => undefined,
          clear() {
            this.events = null;
          },
          unlock() {
            this.unlocks++;
          },
        };
        const tts = {
          synthesize: (text: string, r: { key: string; voiceId: string; lang: string }) =>
            new Promise<Blob>((resolve, reject) => requests.push({ text, ...r, resolve, reject })),
          listVoices: async (key: string) => [{ id: 'v1', name: `listed with ${key}`, description: '', previewUrl: null }],
          preview: async () => new Blob(),
        };
        return { requests, audio, tts };
      }

      function setUp(choice: 'device' | 'elevenlabs' = 'elevenlabs', withKey = true) {
        const speech = fakeSpeech();
        const el = fakeElevenLabs();
        const built = buildKeyed({ speech: speech.port, tts: el.tts, audio: el.audio });
        built.store.open(ws);
        built.store.setAgent('mac', { features: ['lastReply', 'dictationKeys'] });
        if (withKey) built.deliver({ type: 'dictationKeys', elevenlabs: 'test-tts-key' });
        built.store.setReadAloudSource(choice);
        return { ...built, speech, el };
      }

      it('reads with ElevenLabs when picked and the machine holds a key, unlocking both voices', async () => {
        const { store, deliver, speech, el } = setUp();
        expect(store.readAloudSource).toBe('elevenlabs');
        store.startReadAloud();
        expect(el.audio.unlocks).toBe(1);
        deliver({ type: 'lastReply', workspaceId: 'perch-a', text: 'Le travail est fait et les tests sont verts.' });
        expect(el.requests).toHaveLength(1);
        expect(el.requests[0]).toMatchObject({ key: 'test-tts-key', voiceId: 'JBFqnCBsd6RMkjVDRZzb', lang: 'fr' });
        expect(store.readAloud?.state).toBe('loading');
        el.requests[0]!.resolve(new Blob(['mp3']));
        await settle();
        el.audio.events!.ready(12);
        expect(store.readAloud).toEqual({ state: 'playing', position: 0, duration: 12 });
        expect(speech.spoken).toEqual([]);
      });

      it('uses the voice picked in Settings, and remembers the choice', () => {
        const { store, deliver, el, settings } = setUp();
        store.setElevenLabsVoice({ id: 'v1', name: 'Ann' });
        expect(settings.readAloudVoice()).toEqual({ source: 'elevenlabs', voice: { id: 'v1', name: 'Ann' } });
        store.startReadAloud();
        deliver({ type: 'lastReply', workspaceId: 'perch-a', text: 'Done.' });
        expect(el.requests[0]!.voiceId).toBe('v1');
      });

      it('reads with the phone where the machine holds no key', () => {
        const { store, deliver, speech, el } = setUp('elevenlabs', false);
        expect(store.readAloudSource).toBe('device');
        store.startReadAloud();
        expect(el.audio.unlocks).toBe(0);
        deliver({ type: 'lastReply', workspaceId: 'perch-a', text: 'Done.' });
        expect(el.requests).toHaveLength(0);
        expect(speech.spoken).toEqual(['Done.']);
      });

      it('falls back to the phone voice with a notice when ElevenLabs fails', async () => {
        const { store, deliver, speech, el } = setUp();
        store.startReadAloud();
        deliver({ type: 'lastReply', workspaceId: 'perch-a', text: 'Done.' });
        el.requests[0]!.reject(new SynthesisError('quota', 401));
        await settle();
        expect(speech.spoken).toEqual(['Done.']);
        expect(store.readAloud?.state).toBe('playing');
        expect(store.readAloudNotice).toContain('out of credits');
        expect(store.readAloudNotice).not.toContain('test-tts-key');
      });

      it('reads a reply over the cap with the phone, without a request', () => {
        const { store, deliver, speech, el } = setUp();
        store.startReadAloud();
        deliver({ type: 'lastReply', workspaceId: 'perch-a', text: 'Long words here. '.repeat(700) });
        expect(el.requests).toHaveLength(0);
        expect(speech.spoken.length).toBeGreaterThan(0);
        expect(store.readAloudNotice).toContain('too long');
      });

      it('says why when ElevenLabs fails on a browser with no voice of its own', async () => {
        const el = fakeElevenLabs();
        const { store, deliver } = buildKeyed({ tts: el.tts, audio: el.audio });
        store.open(ws);
        store.setAgent('mac', { features: ['lastReply', 'dictationKeys'] });
        deliver({ type: 'dictationKeys', elevenlabs: 'test-tts-key' });
        store.setReadAloudSource('elevenlabs');
        expect(store.canReadAloud).toBe(true);
        store.startReadAloud();
        deliver({ type: 'lastReply', workspaceId: 'perch-a', text: 'Done.' });
        el.requests[0]!.reject(new SynthesisError('network'));
        await settle();
        expect(store.readAloud).toBeNull();
        expect(store.readAloudNotice).toBe('ElevenLabs could not read it: ElevenLabs could not be reached.');
      });

      it('lists voices with a machine key from Settings, naming the machine', async () => {
        const { store } = setUp();
        store.back();
        expect(store.elevenLabsCatalogMachine).toBe('Mac');
        expect((await store.listElevenLabsVoices())[0]!.name).toBe('listed with test-tts-key');
      });
    });

    it('reads with a voice for the language the reply is written in', () => {
      const speech = fakeSpeech();
      const { store, deliver } = buildKeyed({ speech: speech.port });
      store.open(ws);
      store.setAgent('mac', { features: ['lastReply'] });
      store.startReadAloud();
      deliver({ type: 'lastReply', workspaceId: 'perch-a', text: 'Les tests passent et la branche est fusionnée.' });
      expect(speech.langs).toEqual(['fr']);
    });

    it('drops a notice when the workspace is left', () => {
      const speech = fakeSpeech();
      const { store, deliver } = buildKeyed({ speech: speech.port });
      store.open(ws);
      store.setAgent('mac', { features: ['lastReply'] });
      store.startReadAloud();
      deliver({ type: 'lastReply', workspaceId: 'perch-a', text: null });
      store.back();
      expect(store.readAloudNotice).toBeNull();
    });

    it('a dropped machine cancels the request but not a reading already under way', () => {
      const speech = fakeSpeech();
      const { store, deliver } = buildKeyed({ speech: speech.port });
      store.open(ws);
      store.setAgent('mac', { features: ['lastReply'] });
      store.startReadAloud();
      deliver({ type: 'lastReply', workspaceId: 'perch-a', text: 'Reading on.' });
      store.setStatus('mac', 'offline');
      expect(store.readAloud?.state).toBe('playing');
      store.setStatus('mac', 'online');
      store.setAgent('mac', { features: ['lastReply'] });
      store.startReadAloud();
      store.setStatus('mac', 'offline');
      deliver({ type: 'lastReply', workspaceId: 'perch-a', text: 'Too late.' });
      expect(speech.spoken).not.toContain('Too late.');
    });

    it('stops reading when the workspace is left', () => {
      const speech = fakeSpeech();
      const { store, deliver } = buildKeyed({ speech: speech.port });
      store.open(ws);
      store.setAgent('mac', { features: ['lastReply'] });
      store.startReadAloud();
      deliver({ type: 'lastReply', workspaceId: 'perch-a', text: 'Reading.' });
      const before = speech.cancels;
      store.back();
      expect(speech.cancels).toBeGreaterThan(before);
      expect(store.readAloud).toBeNull();
    });
  });

  describe('dictation keys from the agent', () => {
    it('asks only an agent that names the feature, and holds its keys in memory only', () => {
      const { store, deliver, bySent, settings } = buildKeyed();
      store.setAgent('mac', { features: ['lastReply'] });
      expect(bySent('getDictationKeys')).toEqual([]);
      store.setAgent('mac', { features: ['dictationKeys'] });
      expect(bySent('getDictationKeys')).toEqual([{ type: 'getDictationKeys' }]);
      deliver({ type: 'dictationKeys', elevenlabs: 'test-key-1' });
      store.open(ws);
      expect(store.dictationKey('elevenlabs')).toBe('test-key-1');
      expect(store.dictationKey('openrouter')).toBeNull();
      expect(store.presetKeys).toMatchObject({ elevenlabs: true, openrouter: false });
      expect(store.machineHasDictationKey('mac', 'elevenlabs')).toBe(true);
      expect(store.machineHasDictationKey('mac', 'openrouter')).toBe(false);
      expect(JSON.stringify(settings.list())).not.toContain('test-key-1');
    });

    it('deletes the keys an older build stored on this device, and never uses them', () => {
      const { store, storage } = build([mac]);
      storage.write('tarfa.elevenLabsApiKey', 'sk-old');
      storage.write('tarfa.openRouterApiKey', 'sk-or-old');
      store.start();
      expect(storage.read('tarfa.elevenLabsApiKey')).toBeNull();
      expect(storage.read('tarfa.openRouterApiKey')).toBeNull();
      expect(store.presetKeys).toMatchObject({ elevenlabs: false, openrouter: false });
    });

    it('offers no agent key with no workspace open, but counts the machines that provide one', () => {
      const { store, deliver } = buildKeyed();
      store.setAgent('mac', { features: ['dictationKeys'] });
      deliver({ type: 'dictationKeys', openrouter: 'test-key-2' });
      expect(store.dictationKey('openrouter')).toBeNull();
      expect(store.presetKeys.openrouter).toBe(true);
      expect(store.presetKeys.elevenlabs).toBe(false);
      expect(store.dictationKeySources('openrouter')).toEqual(['Mac']);
      expect(store.dictationKeySources('elevenlabs')).toEqual([]);
    });

    it('drops the keys when the machine goes offline or stops naming the feature', () => {
      const { store, deliver } = buildKeyed();
      store.open(ws);
      store.setAgent('mac', { features: ['dictationKeys'] });
      deliver({ type: 'dictationKeys', elevenlabs: 'test-key-1' });
      store.setStatus('mac', 'offline');
      expect(store.dictationKey('elevenlabs')).toBeNull();
      store.setAgent('mac', { features: ['dictationKeys'] });
      deliver({ type: 'dictationKeys', elevenlabs: 'test-key-1' });
      store.setAgent('mac', { features: [] });
      expect(store.dictationKey('elevenlabs')).toBeNull();
    });

    it('drops the keys of a machine switched off, which closes with no offline status', () => {
      const { store, deliver } = buildKeyed();
      store.open(ws);
      store.setAgent('mac', { features: ['dictationKeys'] });
      deliver({ type: 'dictationKeys', elevenlabs: 'test-key-1' });
      store.toggleMachine('mac');
      expect(store.dictationKeySources('elevenlabs')).toEqual([]);
      expect(store.dictationKey('elevenlabs')).toBeNull();
    });

    it("says how the attached workspace's machine takes a key", () => {
      const { store } = buildKeyed();
      store.setAgent('mac', { features: ['dictationKeys', 'setDictationKey'] });
      expect(store.activeKeyRoute).toBe('update');
      store.open(ws);
      expect(store.activeKeyRoute).toBe('page');
      store.setAgent('mac', { features: ['dictationKeys'] });
      expect(store.activeKeyRoute).toBe('cli');
      store.setAgent('mac', { features: [] });
      expect(store.activeKeyRoute).toBe('update');
    });

    it('sends a key to that machine alone, then asks for its keys again on an ok', () => {
      const { store, deliver, bySent } = buildKeyed();
      store.setAgent('mac', { features: ['dictationKeys', 'setDictationKey'] });
      store.setMachineDictationKey('mac', 'openrouter', 'test-key-3');
      expect(bySent('setDictationKey')).toEqual([{ type: 'setDictationKey', id: '1', provider: 'openrouter', key: 'test-key-3' }]);
      expect(store.dictationKeySaves.mac?.openrouter).toEqual({ state: 'pending', id: '1', removing: false });
      const asked = bySent('getDictationKeys').length;
      deliver({ type: 'dictationKeySet', id: '1', provider: 'openrouter', ok: true });
      expect(store.dictationKeySaves.mac?.openrouter).toEqual({ state: 'saved' });
      expect(bySent('getDictationKeys')).toHaveLength(asked + 1);
      deliver({ type: 'dictationKeys', openrouter: 'test-key-3' });
      expect(store.machineHasDictationKey('mac', 'openrouter')).toBe(true);
    });

    it('removes a key with null, and words the agent refusal', () => {
      const { store, deliver, bySent } = buildKeyed();
      store.setAgent('mac', { features: ['dictationKeys', 'setDictationKey'] });
      store.setMachineDictationKey('mac', 'elevenlabs', null);
      expect(bySent('setDictationKey')).toEqual([{ type: 'setDictationKey', id: '1', provider: 'elevenlabs', key: null }]);
      deliver({ type: 'dictationKeySet', id: '1', provider: 'elevenlabs', ok: true });
      expect(store.dictationKeySaves.mac?.elevenlabs).toEqual({ state: 'removed' });
      store.setMachineDictationKey('mac', 'elevenlabs', 'bad key');
      const asked = bySent('getDictationKeys').length;
      deliver({ type: 'dictationKeySet', id: '2', provider: 'elevenlabs', ok: false, error: 'a key holds no whitespace' });
      expect(store.dictationKeySaves.mac?.elevenlabs).toEqual({ state: 'failed', error: 'a key holds no whitespace' });
      expect(bySent('getDictationKeys')).toHaveLength(asked);
      store.setMachineDictationKey('mac', 'elevenlabs', 'test-key-1');
      deliver({ type: 'dictationKeySet', id: '3', provider: 'elevenlabs', ok: false });
      expect(store.dictationKeySaves.mac?.elevenlabs).toEqual({ state: 'failed', error: 'the machine refused it' });
    });

    it('sends nothing to an agent that does not take keys', () => {
      const { store, bySent } = buildKeyed();
      store.setAgent('mac', { features: ['dictationKeys'] });
      store.setMachineDictationKey('mac', 'elevenlabs', 'test-key-1');
      expect(bySent('setDictationKey')).toEqual([]);
      expect(store.dictationKeySaves.mac?.elevenlabs).toBeUndefined();
    });

    it('fails a pending save when the machine drops, or after a silence', () => {
      const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
      const startTimer = (fn: () => void, ms: number) => {
        const t = { fn, ms, live: true };
        timers.push(t);
        return () => void (t.live = false);
      };
      const { store, deliver, bySent } = buildKeyed({ startTimer });
      store.setAgent('mac', { features: ['dictationKeys', 'setDictationKey'] });
      store.setMachineDictationKey('mac', 'elevenlabs', 'test-key-1');
      timers.filter((t) => t.live && t.ms === KEY_SAVE_REPLY_MS).forEach((t) => t.fn());
      expect(store.dictationKeySaves.mac?.elevenlabs).toEqual({ state: 'failed', error: 'the machine did not answer' });
      store.setMachineDictationKey('mac', 'elevenlabs', null);
      const asked = bySent('getDictationKeys').length;
      // The first save's late answer: the file changed, but it says nothing of the removal under way.
      deliver({ type: 'dictationKeySet', id: '1', provider: 'elevenlabs', ok: true });
      expect(store.dictationKeySaves.mac?.elevenlabs).toEqual({ state: 'pending', id: '2', removing: true });
      expect(bySent('getDictationKeys')).toHaveLength(asked + 1);
      store.setMachineDictationKey('mac', 'openrouter', 'test-key-2');
      store.setStatus('mac', 'offline');
      expect(store.dictationKeySaves.mac?.openrouter).toEqual({ state: 'failed', error: 'the machine went offline' });
    });

    it('ignores keys from an agent that never named the feature', () => {
      const { store, deliver } = buildKeyed();
      store.open(ws);
      store.setAgent('mac', { features: [] });
      deliver({ type: 'dictationKeys', elevenlabs: 'test-key-1' });
      expect(store.dictationKey('elevenlabs')).toBeNull();
    });
  });

  it('loads a media preview in chunks inside the session', async () => {
    const { store, deliver, bySent } = buildKeyed();
    store.open(ws);
    store.openFile('/home/u/proj/a.png');
    const [request] = bySent('readMedia');
    expect(request).toMatchObject({ path: '/home/u/proj/a.png' });
    deliver({ type: 'media', id: request!.id, result: 'ok', mediaType: 'image/png', size: 3 });
    deliver({ type: 'mediaChunk', id: request!.id, seq: 0, data: btoa('\x01\x02\x03') });
    await settle();
    expect(bySent('mediaAck')).toEqual([{ type: 'mediaAck', id: request!.id, seq: 0 }]);
    expect(store.fileView?.blobUrl).toMatch(/^blob:/);
    expect(store.viewError).toBeNull();
  });

  it('shows the too-large state for a file over its cap', async () => {
    const { store, deliver, bySent } = buildKeyed();
    store.open(ws);
    store.openFile('/home/u/proj/a.png');
    deliver({ type: 'media', id: bySent('readMedia')[0]!.id, result: 'too-large' });
    await settle();
    expect(store.fileView?.truncated).toBe(true);
  });

  it.each([
    ['forbidden', 'may not read it'],
    ['not-found', 'not found'],
  ] as const)('says why the agent refused a preview (%s)', async (result, words) => {
    const { store, deliver, bySent } = buildKeyed();
    store.open(ws);
    store.openFile('/home/u/proj/a.png');
    deliver({ type: 'media', id: bySent('readMedia')[0]!.id, result });
    await settle();
    expect(store.viewError).toContain(words);
    expect(store.viewError).not.toMatch(/HTTP/);
  });

  it('cancels a transfer when the viewer moves to another file or closes', () => {
    const { store, bySent } = buildKeyed();
    store.open(ws);
    store.openFile('/home/u/proj/a.png');
    store.openFile('/home/u/proj/b.png');
    store.closeViewer();
    expect(bySent('mediaCancel').map((m) => m.id)).toEqual(bySent('readMedia').map((m) => m.id));
  });

  it('opens the browser view as a stream inside the session', async () => {
    const { store, deliver, bySent } = buildKeyed();
    deliver({ type: 'browserSessions', sessions: [{ name: 'perch-a' }] });
    expect(store.supportsBrowser('mac')).toBe(true);
    store.openBrowserView('mac', 'perch-a');
    const states: string[] = [];
    const stream = store.openBrowserStream({ onFrame: () => undefined, onUrl: () => undefined, onState: (s) => states.push(s) });
    stream!.open();
    await settle();
    const [opened] = bySent('browserOpen');
    expect(opened).toMatchObject({ session: 'perch-a' });
    expect(JSON.parse(bySent('browser')[0]!.data as string)).toEqual({ type: 'auth', token: '' });
    deliver({ type: 'browser', stream: opened!.stream, data: JSON.stringify({ type: 'authResult', ok: true }) });
    expect(states).toEqual(['connecting', 'online']);
    expect(bySent('browserAck')).toEqual([{ type: 'browserAck', stream: opened!.stream }]);
    stream!.close();
  });

  it('keeps the connection log buffered when the agent refuses the batch', async () => {
    const connectionLog = {
      push: () => ({ sess: 's', seq: 0, t: 0, kind: 'k', online: true, vis: 'visible' }),
      pendingFor: () => [{ sess: 's', seq: 4, t: 1, kind: 'online', online: true, vis: 'visible' }],
      markFlushed: vi.fn(),
      snapshot: () => [],
    };
    const { deliver, bySent } = buildKeyed({ connectionLog });
    deliver({ type: 'clientLogAck', id: bySent('clientLog')[0]!.id, ok: false });
    await settle();
    expect(connectionLog.markFlushed).not.toHaveBeenCalled();
  });

  it('flushes the connection log inside the session and marks it flushed on the agent ack', async () => {
    let pending = [{ sess: 's', seq: 4, t: 1, kind: 'online', online: true, vis: 'visible' }];
    const flushedTo: number[] = [];
    const connectionLog = {
      push: () => ({ sess: 's', seq: 0, t: 0, kind: 'k', online: true, vis: 'visible' }),
      pendingFor: () => pending,
      markFlushed: (_m: string, seq: number) => {
        flushedTo.push(seq);
        pending = [];
      },
      snapshot: () => [],
    };
    const { deliver, bySent } = buildKeyed({ connectionLog, logMeta: { shell: 'pwa' } });
    const [batch] = bySent('clientLog');
    expect(batch).toMatchObject({ batch: { shell: 'pwa', events: [{ seq: 4 }] } });
    deliver({ type: 'clientLogAck', id: batch!.id, ok: true });
    await settle();
    expect(flushedTo).toEqual([4]);
  });
});

describe('TarfaStore device key', () => {
  type Info = import('./store.svelte').DeviceKeyInfo;
  const make = (deviceKey: () => Promise<Info>, replaceDeviceKey?: () => Promise<Info>, machines: MachineConfig[] = []) => {
    const aggregator = new WorkspaceAggregator();
    const manager = new ConnectionManager({
      secureSocketFactory: () => () => ({ send: () => undefined, close: () => undefined, onMessage: () => undefined, onOpen: () => undefined, onClose: () => undefined }),
      aggregator,
      onMessage: () => undefined,
      onStatus: () => undefined,
      schedule: () => undefined,
    });
    const settings = new SettingsStore(memStorage(machines));
    const store = new TarfaStore({ settings, manager, aggregator, deviceKey, replaceDeviceKey, ...prompts });
    return Object.assign(store, { reconnected: vi.spyOn(manager, 'reconnect') });
  };
  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  const fresh: Info = { fingerprint: 'new', storage: { x25519: 'noble', ed25519: 'noble' } };
  const unreadable = () => Promise.reject(new UnreadableDeviceKeyError('stored device key is unreadable'));

  it('offers a new device key only when the stored one is unreadable', async () => {
    const broken = make(unreadable, async () => fresh);
    const failing = make(() => Promise.reject(new Error('IndexedDB unavailable')), async () => fresh);
    const fine = make(async () => fresh, async () => fresh);
    await settle();
    expect(broken.deviceKeyUnreadable).toBe(true);
    expect(failing.deviceKeyUnreadable).toBe(false);
    expect(fine.deviceKeyUnreadable).toBe(false);
  });

  it('replaces an unreadable device key and reconnects the machines it connects', async () => {
    const keyed = { id: 'r', name: 'R', addresses: ['ws://127.0.0.1:8/acct'], agentKey };
    const off = { id: 'd', name: 'D', addresses: ['ws://127.0.0.1:9/'], agentKey, enabled: false };
    const replace = vi.fn(async () => fresh);
    const store = make(unreadable, replace, [keyed, off]);
    store.start();
    await settle();
    store.reconnected.mockClear();
    await store.replaceDeviceKey();
    expect(replace).toHaveBeenCalledOnce();
    expect(store.deviceKey?.fingerprint).toBe('new');
    expect(store.deviceKeyError).toBeNull();
    expect(store.deviceKeyUnreadable).toBe(false);
    expect(store.reconnected.mock.calls).toEqual([['r']]);
  });

  it('never replaces a readable device key', async () => {
    const replace = vi.fn(async () => fresh);
    const store = make(async () => ({ ...fresh, fingerprint: 'old' }), replace);
    await settle();
    await store.replaceDeviceKey();
    expect(replace).not.toHaveBeenCalled();
    expect(store.deviceKey?.fingerprint).toBe('old');
  });

  it('keeps the reason the device key could not be loaded, for Diagnostics', async () => {
    const store = make(() => Promise.reject(new DOMException('The object can not be cloned.', 'DataCloneError')));
    await Promise.resolve();
    await Promise.resolve();
    expect(store.deviceKey).toBeNull();
    expect(store.deviceKeyError).toBe('DataCloneError: The object can not be cloned.');
  });

  it('has no error once the device key loads', async () => {
    const store = make(async () => ({ fingerprint: 'ab', storage: { x25519: 'noble', ed25519: 'noble' } }));
    await Promise.resolve();
    await Promise.resolve();
    expect(store.deviceKey?.fingerprint).toBe('ab');
    expect(store.deviceKeyError).toBeNull();
  });
});

describe('TarfaStore dictation presets', () => {
  it('starts on the first preset, and remembers the one picked', () => {
    const { store, storage } = build();
    store.start();
    machineKeys(store, 'mac', { elevenlabs: 'sk-el', openrouter: 'sk-or' });
    expect(store.currentPreset.id).toBe('scribe-v3');
    store.selectPreset('clean');
    expect(store.currentPreset.id).toBe('clean');
    expect(storage.read('tarfa.dictationPreset')).toBe('clean');
  });

  it('saves an edited list, falling back to the first preset when the current one is gone', () => {
    const { store } = build();
    store.start();
    machineKeys(store, 'mac', { elevenlabs: 'sk-el', openrouter: 'sk-or' });
    store.selectPreset('fast');
    const list = DEFAULT_PRESETS.filter((p) => p.id !== 'fast');
    store.saveDictationPresets(list);
    expect(store.dictationPresets).toEqual(list);
    expect(store.currentPreset.id).toBe('scribe-v3');
  });

  it('uses a preset that has a key when the chosen one has none', () => {
    const { store } = build();
    store.start();
    machineKeys(store, 'mac', { openrouter: 'sk-or' });
    expect(store.currentPreset.id).toBe('clean');
  });

  it('leaves the terminal for Settings with a new preset to fill in', () => {
    const { store } = build();
    store.start();
    store.addDictationPreset();
    expect(store.view).toBe('settings');
    expect(store.active).toBeNull();
    expect(store.addingPreset).toBe(true);
  });

  it("leaves the terminal for the attached machine's page, at the key a setup explanation pointed to", () => {
    const { store } = build([mac]);
    store.start();
    store.open({ machineId: 'mac', id: 'w', name: 'w', projectPath: '/w', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const });
    store.openDictationKeySettings('openrouter');
    expect(store.view).toBe('settings');
    expect(store.active).toBeNull();
    expect(store.dictationKeyFocus).toEqual({ machineId: 'mac', provider: 'openrouter' });
  });

  it('resets to the built-in defaults', () => {
    const { store, storage } = build();
    store.start();
    store.saveDictationPresets([DEFAULT_PRESETS[1]!]);
    store.resetDictationPresets();
    expect(store.dictationPresets).toEqual(DEFAULT_PRESETS);
    expect(storage.read('tarfa.dictationPresets')).toBe('');
  });
});

describe('TarfaStore orchestrator folds', () => {
  it('starts every orchestrator folded and toggles each one on its own', () => {
    const { store } = build();
    expect(store.expandedParents.has('mac:perch-o')).toBe(false);
    store.toggleChildren('mac:perch-o');
    expect(store.expandedParents.has('mac:perch-o')).toBe(true);
    expect(store.expandedParents.has('mac:perch-p')).toBe(false);
    store.toggleChildren('mac:perch-o');
    expect(store.expandedParents.has('mac:perch-o')).toBe(false);
  });

  it('keeps the fold out of storage, like the parked group', () => {
    const { store, storage } = build();
    const write = vi.spyOn(storage, 'write');
    store.toggleChildren('mac:perch-o');
    expect(write).not.toHaveBeenCalled();
  });
});

describe('TarfaStore folded stages', () => {
  it('starts with every stage open and folds each one on its own, by name', () => {
    const { store } = build();
    expect(store.collapsedStages.size).toBe(0);
    store.toggleStage('In review');
    expect([...store.collapsedStages]).toEqual(['In review']);
    store.toggleStage('In review');
    expect(store.collapsedStages.size).toBe(0);
  });
});

describe('TarfaStore stages setting', () => {
  it('is off by default, persists, and gates the stages an agent offers', () => {
    const { store, storage } = build([mac]);
    store.start();
    store.setAgent('mac', { features: ['stages'] });
    expect(store.stagesView).toBe(false);
    expect(store.supportsStages('mac')).toBe(false);
    store.setStagesView(true);
    expect(store.supportsStages('mac')).toBe(true);
    expect(storage.read('tarfa.stagesView')).toBe('1');
    store.setAgent('mac', { features: [] });
    expect(store.supportsStages('mac')).toBe(false);
  });

  it('reads the setting back at start', () => {
    const { store, storage } = build([mac]);
    storage.write('tarfa.stagesView', '1');
    store.start();
    expect(store.stagesView).toBe(true);
  });
});

describe('TarfaStore lead setting', () => {
  it('is off by default, persists, and gates the lead an agent offers', () => {
    const { store, storage } = build([mac]);
    store.start();
    store.setAgent('mac', { features: ['lead'] });
    expect(store.supportsLead('mac')).toBe(false);
    store.setOfferLead(true);
    expect(store.supportsLead('mac')).toBe(true);
    expect(storage.read('tarfa.offerLead')).toBe('1');
    store.setAgent('mac', { features: [] });
    expect(store.supportsLead('mac')).toBe(false);
  });

  it('reads the setting back at start', () => {
    const { store, storage } = build([mac]);
    storage.write('tarfa.offerLead', '1');
    store.start();
    expect(store.offerLead).toBe(true);
  });

  it('offers the role to an unboxed Claude only, and always lets a lead stop', () => {
    const { store } = build([mac]);
    store.start();
    store.setAgent('mac', { features: ['lead'] });
    const ws = { machineId: 'mac', id: 'perch-a', name: 'a', projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const };
    const open = (over: Partial<NonNullable<typeof store.active>>) => {
      store.active = { ...ws, ...over };
      return store.canLead;
    };
    expect(open({})).toBe(false);
    expect(open({ lead: true })).toBe(true);
    store.setOfferLead(true);
    expect(open({})).toBe(true);
    expect(open({ box: 'acme-1' })).toBe(false);
    expect(open({ command: 'bash' })).toBe(false);
  });
});

describe('TarfaStore project colors', () => {
  const machine = { ...mac, defaultPath: '/home/u/workspace' };
  const row = (id: string, projectPath: string, over: Record<string, unknown> = {}) => ({
    machineId: 'mac', id, name: id, projectPath, command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback', ...over,
  });
  function listed(workspaces: unknown[]) {
    const { store, sockets } = build([machine]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    sockets['wss://mac']!.deliver({ type: 'workspaces', workspaces });
    const byId = (id: string) => store.workspaces.find((w) => w.id === id)!;
    return { store, byId };
  }
  const root = (path: string) => ({ project: { root: path } });

  it("colors a workspace by its project's label", () => {
    const { store, byId } = listed([row('a-1', '/home/u/workspace/foo/a', root('/home/u/workspace/foo/a'))]);
    expect(store.projectColorOf(byId('a-1'))).toBe(projectColor({ label: 'foo/a' }));
  });

  it('gives a worktree the color of its main checkout, and a declared color as declared', () => {
    const { store, byId } = listed([
      row('a-1', '/home/u/workspace/foo/a', { project: { root: '/home/u/workspace/foo/a', color: '#1c805a', source: 'project' } }),
      row('a-2', '/home/u/workspace/foo/a/.worktrees/x', { project: { root: '/home/u/workspace/foo/a', color: '#1c805a', source: 'project' } }),
    ]);
    expect(store.projectColorOf(byId('a-2'))).toBe(store.projectColorOf(byId('a-1')));
    expect(store.projectColorOf(byId('a-1'))).toBe(projectColor({ label: 'foo/a', color: '#1c805a', source: 'project' }));
  });

  it('leaves a workspace from an older agent uncolored beside a colored one', () => {
    const { store, byId } = listed([row('a-1', '/home/u/workspace/foo/a', root('/home/u/workspace/foo/a')), row('b-1', '/home/u/workspace/bar')]);
    expect(store.projectColorOf(byId('a-1'))).not.toBeNull();
    expect(store.projectColorOf(byId('b-1'))).toBeNull();
  });

  it('colors a folder only when its top-level rows are one project', () => {
    const { store } = listed([
      row('a-1', '/home/u/workspace/foo/a', root('/home/u/workspace/foo/a')),
      row('b-1', '/home/u/workspace/foo/b', root('/home/u/workspace/foo/b')),
      row('t-1', '/home/u/workspace/tool', root('/home/u/workspace/tool')),
      row('t-2', '/home/u/workspace/foo/a', { ...root('/home/u/workspace/foo/a'), parentId: 't-1' }),
    ]);
    expect(store.folderColor('foo')).toBeNull();
    expect(store.folderColor('foo/a')).toBe(projectColor({ label: 'foo/a' }));
    expect(store.folderColor('tool')).toBe(projectColor({ label: 'tool' }));
    expect(store.folderColor('nothing')).toBeNull();
  });
});

describe('TarfaStore project chips', () => {
  const machine = { ...mac, defaultPath: '/home/u/workspace' };
  const row = (id: string, folder: string | null, over: Record<string, unknown> = {}) => ({
    machineId: 'mac', id, name: id, projectPath: `/home/u/workspace/${folder ?? 'plain'}`, command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback',
    ...(folder === null ? {} : { project: { root: `/home/u/workspace/${folder}` } }),
    ...over,
  });
  function listed(workspaces: unknown[]) {
    const { store, sockets, storage } = build([machine]);
    store.start();
    sockets['wss://mac']!.open();
    sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    sockets['wss://mac']!.deliver({ type: 'workspaces', workspaces });
    const byId = (id: string) => store.workspaces.find((w) => w.id === id)!;
    return { store, byId, storage, deliver: (w: unknown[]) => sockets['wss://mac']!.deliver({ type: 'workspaces', workspaces: w }) };
  }

  it('hides nothing until the switch is on, and persists the switch', () => {
    const { store, byId, storage } = listed([row('a', 'foo/a'), row('b', 'foo/b')]);
    store.togglePickedProject('foo/a');
    expect(store.isHiddenByChips(byId('b'))).toBe(false);
    store.setShowProjectChips(true);
    expect(storage.read('tarfa.projectSpotlight')).toBe('1');
    expect(store.projectChips.map((c) => c.label)).toEqual(['foo/a', 'foo/b']);
  });

  it('hides every other project, and a row from an agent with no project, until tapped again', () => {
    const { store, byId } = listed([row('a', 'foo/a'), row('b', 'foo/b'), row('c', null)]);
    store.setShowProjectChips(true);
    store.togglePickedProject('foo/a');
    expect([store.isHiddenByChips(byId('a')), store.isHiddenByChips(byId('b')), store.isHiddenByChips(byId('c'))]).toEqual([false, true, true]);
    store.togglePickedProject('foo/a');
    expect(store.isHiddenByChips(byId('b'))).toBe(false);
  });

  it('lights several projects at once, and untaps one alone', () => {
    const { store, byId } = listed([row('a', 'foo/a'), row('b', 'foo/b'), row('c', 'foo/c')]);
    store.setShowProjectChips(true);
    store.togglePickedProject('foo/a');
    store.togglePickedProject('foo/b');
    expect(store.pickedProjects).toEqual(['foo/a', 'foo/b']);
    expect([store.isHiddenByChips(byId('a')), store.isHiddenByChips(byId('b')), store.isHiddenByChips(byId('c'))]).toEqual([false, false, true]);
    store.togglePickedProject('foo/a');
    expect([store.isHiddenByChips(byId('a')), store.isHiddenByChips(byId('b'))]).toEqual([true, false]);
  });

  it('picks every project of a folder at once, completing a partial pick, then drops them and only them', () => {
    const { store } = listed([row('a', 'foo/a'), row('b', 'foo/b'), row('c', 'bar/c')]);
    store.setShowProjectChips(true);
    store.togglePickedProject('bar/c');
    store.togglePickedProject('foo/b');
    store.togglePickedFolder('foo');
    expect([...store.pickedProjects].sort()).toEqual(['bar/c', 'foo/a', 'foo/b']);
    store.togglePickedFolder('foo');
    expect(store.pickedProjects).toEqual(['bar/c']);
  });

  it('forgets a picked project that left the list when its folder is dropped', () => {
    const rows = [row('a', 'foo/a'), row('b', 'foo/b'), row('c', 'foo/c')];
    const { store, byId, deliver } = listed(rows);
    store.setShowProjectChips(true);
    store.togglePickedFolder('foo');
    deliver(rows.slice(0, 2));
    store.togglePickedFolder('foo');
    deliver(rows);
    expect(store.isHiddenByChips(byId('a'))).toBe(false);
  });

  it('shows only the pinned projects, keeping a chip for every project', () => {
    const { store } = listed([row('a', 'foo/a'), row('b', 'foo/b'), row('c', 'foo/c')]);
    store.setShowProjectChips(true);
    store.togglePickedProject('foo/a');
    store.togglePickedProject('foo/c');
    expect(store.visibleWorkspaces.map((w) => w.id)).toEqual(['a', 'c']);
    expect(store.projectChips.map((c) => c.label)).toEqual(['foo/a', 'foo/b', 'foo/c']);
  });

  it('steps Next through the pinned projects only', () => {
    const { store, byId } = listed([row('a', 'foo/a'), row('b', 'foo/b'), row('c', 'foo/a', { projectPath: '/home/u/workspace/foo/a/.worktrees/x' })]);
    store.setShowProjectChips(true);
    store.togglePickedProject('foo/a');
    store.open(byId('a'));
    expect(store.nextWorkspace?.id).toBe('c');
  });

  it('counts the hidden workspaces that need you', () => {
    const { store } = listed([row('a', 'foo/a'), row('b', 'foo/b', { status: 'needs-feedback' }), row('c', null, { status: 'needs-feedback' }), row('d', 'foo/b', { status: 'finished' })]);
    store.setShowProjectChips(true);
    expect(store.hiddenNeedingYou).toBe(0);
    store.togglePickedProject('foo/a');
    expect(store.hiddenNeedingYou).toBe(2);
  });

  it('clears every pick in one go', () => {
    const { store, byId } = listed([row('a', 'foo/a'), row('b', 'foo/b'), row('c', 'foo/c')]);
    store.setShowProjectChips(true);
    store.togglePickedProject('foo/a');
    store.togglePickedProject('foo/b');
    store.clearPickedProjects();
    expect(store.pickedProjects).toEqual([]);
    expect(store.isHiddenByChips(byId('c'))).toBe(false);
  });

  it('keeps showing the picked projects still listed when one leaves', () => {
    const { store, byId, deliver } = listed([row('a', 'foo/a'), row('b', 'foo/b'), row('c', 'foo/c')]);
    store.setShowProjectChips(true);
    store.togglePickedProject('foo/a');
    store.togglePickedProject('foo/b');
    deliver([row('b', 'foo/b'), row('c', 'foo/c')]);
    expect([store.isHiddenByChips(byId('b')), store.isHiddenByChips(byId('c'))]).toEqual([false, true]);
  });

  it('stops hiding once the picked project leaves the list', () => {
    const { store, byId, deliver } = listed([row('a', 'foo/a'), row('b', 'foo/b')]);
    store.setShowProjectChips(true);
    store.togglePickedProject('foo/a');
    deliver([row('b', 'foo/b')]);
    expect(store.isHiddenByChips(byId('b'))).toBe(false);
  });

  it('stops hiding once a single project is left, since no chip is shown to clear it', () => {
    const { store, byId, deliver } = listed([row('a', 'foo/a'), row('b', 'foo/b'), row('c', null)]);
    store.setShowProjectChips(true);
    store.togglePickedProject('foo/a');
    deliver([row('a', 'foo/a'), row('c', null)]);
    expect(store.projectChips).toEqual([]);
    expect(store.isHiddenByChips(byId('c'))).toBe(false);
  });

  it('offers chips for the projects the filter leaves, and ignores a pick it filters out', () => {
    const { store, byId } = listed([row('a', 'foo/a'), row('b', 'foo/b'), row('x', 'bar/x')]);
    store.setShowProjectChips(true);
    store.togglePickedProject('bar/x');
    store.setFolderFilter(['foo']);
    expect(store.projectChips.map((c) => c.label)).toEqual(['foo/a', 'foo/b']);
    expect(store.isHiddenByChips(byId('a'))).toBe(false);
  });

  it('clears the pick when the switch goes off', () => {
    const { store } = listed([row('a', 'foo/a'), row('b', 'foo/b')]);
    store.setShowProjectChips(true);
    store.togglePickedProject('foo/a');
    store.setShowProjectChips(false);
    store.setShowProjectChips(true);
    expect(store.pickedProjects).toEqual([]);
  });

  it("lights a child with its orchestrator's project", () => {
    const { store, byId } = listed([row('p', 'tool'), row('c', 'foo/web', { parentId: 'p' }), row('x', 'foo/x')]);
    store.setShowProjectChips(true);
    store.togglePickedProject('tool');
    expect([store.isHiddenByChips(byId('c')), store.isHiddenByChips(byId('x'))]).toEqual([false, true]);
  });
});

describe('TarfaStore workspace links', () => {
  const w = (id: string) => ({ machineId: 'mac', id, name: id, projectPath: '/a', command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback' as const });
  const setup = () => {
    const timer = manualTimer();
    const built = build([mac], undefined, timer.startTimer);
    built.store.start();
    const online = () => {
      built.sockets['wss://mac']!.open();
      built.sockets['wss://mac']!.deliver({ type: 'authResult', ok: true });
    };
    const list = (...ids: string[]) => built.sockets['wss://mac']!.deliver({ type: 'workspaces', workspaces: ids.map(w) });
    return { ...built, timer, online, list };
  };
  const link = (id: string, key = agentKey) => `https://pwa.example/#open?k=${key}&w=${id}`;

  it('opens the workspace once its machine lists it', () => {
    const { store, online, list } = setup();
    expect(store.openWorkspaceLink(link('app-3'))).toBe(true);
    expect(store.view).toBe('list');
    online();
    list('app-1', 'app-3');
    expect(store.active?.id).toBe('app-3');
    expect(store.view).toBe('terminal');
    expect(store.actionError).toBeNull();
  });

  it('waits past a list from before the link and asks the machine for a fresh one', () => {
    const { store, online, list, sockets } = setup();
    online();
    list('app-1');
    const sent = sockets['wss://mac']!.sent.length;
    store.openWorkspaceLink(link('app-3'));
    expect(sockets['wss://mac']!.sent.length).toBeGreaterThan(sent);
    expect(store.actionError).toBeNull();
    list('app-1', 'app-3');
    expect(store.active?.id).toBe('app-3');
  });

  it('says the workspace is gone when a fresh list lacks it', () => {
    const { store, online, list } = setup();
    store.openWorkspaceLink(link('app-3'));
    online();
    list('app-1');
    expect(store.active).toBeNull();
    expect(store.actionError).toMatch(/app-3/);
  });

  it('says a key no entry holds is not paired, and gives up on a machine that never answers', () => {
    const { store, timer } = setup();
    store.openWorkspaceLink(link('app-3', generateAgentKeys().x25519.publicKey));
    expect(store.actionError).toBeTruthy();
    store.dismissActionError();
    store.openWorkspaceLink(link('app-3'));
    timer.fireAll();
    expect(store.actionError).toMatch(/Mac/);
  });

  it('drops the link quietly once the user moves on, and a newer link replaces an older one', () => {
    const { store, online, list, timer } = setup();
    store.openWorkspaceLink(link('app-3'));
    store.goSettings();
    online();
    list('app-3');
    expect(store.active).toBeNull();
    store.back();
    store.openWorkspaceLink(link('app-1'));
    store.openWorkspaceLink(link('app-3'));
    list('app-1', 'app-3');
    expect(store.active?.id).toBe('app-3');
    timer.fireAll();
    expect(store.actionError).toBeNull();
  });

  it('gives up quietly on an unreachable machine once the user has moved on', () => {
    const { store, timer } = setup();
    store.openWorkspaceLink(link('app-3'));
    store.goSettings();
    timer.fireAll();
    expect(store.actionError).toBeNull();
  });

  it('leaves other links to the browser: a pairing link, another origin', () => {
    const { store } = setup();
    expect(store.openWorkspaceLink('https://pwa.example/#pair?u=wss://x')).toBe(false);
    expect(store.openWorkspaceLink(`https://elsewhere.example/#open?k=${agentKey}&w=app-3`)).toBe(false);
    expect(store.openWorkspaceLink(`#open?k=${agentKey}&w=app-3`)).toBe(true);
  });
});
