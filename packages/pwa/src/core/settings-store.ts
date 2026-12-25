import { moveItem } from './drag-reorder';
import type { StoragePort } from './ports/storage';
import { READ_ALOUD_RATES } from './read-aloud';
import { parseReadAloudVoice, type ReadAloudVoiceChoice } from './read-aloud-voice';
import type { FilterMode } from './project-folders';
import { parseAgentKey } from './agent-key';
import { normalizeAddress } from './machine-addresses';
import { parseLanguageChoice, type LanguageChoice } from './i18n/language';
import { DEFAULT_PRESETS, parsePresets, type DictationPreset } from './dictation-presets';

export interface MachineConfig {
  id: string;
  name: string;
  // Where the agent is reached, tried in this order: its own listener, behind `tailscale serve`,
  // Funnel or a proxy. Stored normalized (`normalizeAddress`).
  addresses: string[];
  defaultPath?: string; // root that relative New-workspace paths resolve against
  enabled?: boolean; // absent = enabled; false = user switched the machine off
  // The agent's X25519 public key (base64url), which the Noise session pins.
  agentKey: string;
  // A one-time pairing secret from a pairing link, presented until this device's key is enrolled;
  // cleared once the machine has accepted it. Its enrolled device key authenticates it from then on.
  pairing?: string;
}

// A machine the app tries to reach: switched on, with an agent key the session can pin and an
// address to dial. Storage is read as it is, so an entry missing either is listed but never
// connected.
export function isConnectable(machine: Pick<MachineConfig, 'agentKey' | 'enabled' | 'addresses'>): boolean {
  return (
    machine.enabled !== false &&
    parseAgentKey(machine.agentKey) !== null &&
    Array.isArray(machine.addresses) &&
    machine.addresses.length > 0 &&
    machine.addresses.every((address) => normalizeAddress(address) !== null)
  );
}

const KEY = 'tarfa.machines';
const LAST_MACHINE_KEY = 'tarfa.lastMachine';
const LAST_COMMAND_KEY = 'tarfa.lastCommand';
const FILE_WRAP_KEY = 'tarfa.fileWrap';
const TERMINAL_FONT_SIZE_KEY = 'tarfa.terminalFontSize';
const SHARE_LINKS_KEY = 'tarfa.shareLinks';
const CHOOSY_LINKS_KEY = 'tarfa.choosyLinks';
const GROUP_BY_PROJECT_KEY = 'tarfa.groupByProject';
const STAGES_VIEW_KEY = 'tarfa.stagesView';
const OFFER_LEAD_KEY = 'tarfa.offerLead';
const PROJECT_CHIPS_KEY = 'tarfa.projectSpotlight';
const READ_ALOUD_RATE_KEY = 'tarfa.readAloudRate';
const READ_ALOUD_VOICE_KEY = 'tarfa.readAloudVoice';
const LANGUAGE_KEY = 'tarfa.language';
// Read by no build since dictation keys moved to the machines; only deleted.
const ELEVENLABS_API_KEY = 'tarfa.elevenLabsApiKey';
const OPENROUTER_API_KEY = 'tarfa.openRouterApiKey';
const DICTATION_PRESETS_KEY = 'tarfa.dictationPresets';
const DICTATION_PRESET_KEY = 'tarfa.dictationPreset';
const FOLDER_FILTER_KEY = 'tarfa.folderFilter';
const FOLDER_HIDDEN_KEY = 'tarfa.folderHidden';
const FOLDER_FILTER_MODE_KEY = 'tarfa.folderFilterMode';

export const TERMINAL_FONT_MIN = 8;
export const TERMINAL_FONT_MAX = 24;
export const TERMINAL_FONT_DEFAULT = 13;

export function clampFontSize(size: number): number {
  return Math.min(TERMINAL_FONT_MAX, Math.max(TERMINAL_FONT_MIN, Math.round(size)));
}

export class SettingsStore {
  constructor(private readonly storage: StoragePort) {}

  list(): MachineConfig[] {
    const raw = this.storage.read(KEY);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      // An entry from before token enrolment was removed may hold a token: dropped on read, and
      // gone from storage at the next write.
      return Array.isArray(parsed) ? (parsed as Array<MachineConfig & { token?: unknown }>).map(({ token: _, ...m }) => m) : [];
    } catch {
      return [];
    }
  }

  // An existing id is replaced where it stands, so a re-pairing keeps the owner's order.
  add(config: MachineConfig): void {
    const machines = this.list();
    const next = machines.some((m) => m.id === config.id)
      ? machines.map((m) => (m.id === config.id ? config : m))
      : [...machines, config];
    this.persist(next);
  }

  move(id: string, to: number): void {
    const machines = this.list();
    const from = machines.findIndex((m) => m.id === id);
    if (from < 0 || to === from || to < 0 || to >= machines.length) return;
    this.persist(moveItem(machines, from, to));
  }

  update(id: string, patch: { addresses: string[]; defaultPath?: string; agentKey?: string }): void {
    const machines = this.list();
    if (!machines.some((m) => m.id === id)) return;
    this.persist(
      machines.map((m) =>
        m.id === id
          ? {
              ...m,
              addresses: patch.addresses,
              defaultPath: patch.defaultPath ?? m.defaultPath,
              agentKey: patch.agentKey ?? m.agentKey,
            }
          : m,
      ),
    );
  }

  // Forgets a spent pairing secret.
  clearPairing(id: string): void {
    const machines = this.list();
    if (!machines.some((m) => m.id === id && m.pairing)) return;
    this.persist(machines.map((m) => (m.id === id ? { ...m, pairing: undefined } : m)));
  }

  remove(id: string): void {
    this.persist(this.list().filter((m) => m.id !== id));
  }

  setEnabled(id: string, enabled: boolean): void {
    const machines = this.list();
    if (!machines.some((m) => m.id === id)) return;
    this.persist(machines.map((m) => (m.id === id ? { ...m, enabled } : m)));
  }

  lastMachine(): string | null {
    return this.storage.read(LAST_MACHINE_KEY);
  }

  setLastMachine(id: string): void {
    this.storage.write(LAST_MACHINE_KEY, id);
  }

  // The command run for the last create, so the New workspace view can preselect it.
  lastCommand(): string | null {
    return this.storage.read(LAST_COMMAND_KEY);
  }

  setLastCommand(command: string): void {
    this.storage.write(LAST_COMMAND_KEY, command);
  }

  // Project-folder filter pills on the home list, persisted so the selection survives
  // navigation (WorkspaceList remounts on the narrow layout) and app reload.
  folderFilter(): string[] {
    return this.readKeys(FOLDER_FILTER_KEY);
  }

  setFolderFilter(keys: string[]): void {
    this.storage.write(FOLDER_FILTER_KEY, JSON.stringify(keys));
  }

  // The hidden-folder selection, kept in its own key so a transient "show only" focus never
  // wipes a hide the user set once.
  folderHidden(): string[] {
    return this.readKeys(FOLDER_HIDDEN_KEY);
  }

  setFolderHidden(keys: string[]): void {
    this.storage.write(FOLDER_HIDDEN_KEY, JSON.stringify(keys));
  }

  // Which of the two selections is live. Unset reads as 'only', so an existing installation's
  // persisted `folderFilter` keeps meaning exactly what it did before hide mode existed.
  folderFilterMode(): FilterMode {
    return this.storage.read(FOLDER_FILTER_MODE_KEY) === 'hide' ? 'hide' : 'only';
  }

  setFolderFilterMode(mode: FilterMode): void {
    this.storage.write(FOLDER_FILTER_MODE_KEY, mode);
  }

  private readKeys(key: string): string[] {
    const raw = this.storage.read(key);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as string[]) : [];
    } catch {
      return [];
    }
  }

  // File viewer word-wrap preference. Defaults on (friendlier on a narrow phone); only an
  // explicit '0' means off, so an unset key reads as on.
  fileWrap(): boolean {
    return this.storage.read(FILE_WRAP_KEY) !== '0';
  }

  setFileWrap(on: boolean): void {
    this.storage.write(FILE_WRAP_KEY, on ? '1' : '0');
  }

  // Home list grouped under project headers. Off unless set.
  groupByProject(): boolean {
    return this.storage.read(GROUP_BY_PROJECT_KEY) === '1';
  }

  setGroupByProject(on: boolean): void {
    this.storage.write(GROUP_BY_PROJECT_KEY, on ? '1' : '0');
  }

  // Project chips on the home list, a second filter by project. Off unless set. The key keeps
  // the feature's first name so a switch already on stays on.
  showProjectChips(): boolean {
    return this.storage.read(PROJECT_CHIPS_KEY) === '1';
  }

  setShowProjectChips(on: boolean): void {
    this.storage.write(PROJECT_CHIPS_KEY, on ? '1' : '0');
  }

  // Workspace stages in the home list and the status picker (being tried out). Off unless set.
  stagesView(): boolean {
    return this.storage.read(STAGES_VIEW_KEY) === '1';
  }

  setStagesView(on: boolean): void {
    this.storage.write(STAGES_VIEW_KEY, on ? '1' : '0');
  }

  // Offer to make a workspace the lead. Off unless set: most people have no use for one.
  offerLead(): boolean {
    return this.storage.read(OFFER_LEAD_KEY) === '1';
  }

  setOfferLead(on: boolean): void {
    this.storage.write(OFFER_LEAD_KEY, on ? '1' : '0');
  }

  // Open terminal links with the share sheet instead of the browser (Android). Off unless set.
  shareLinks(): boolean {
    return this.storage.read(SHARE_LINKS_KEY) === '1';
  }

  setShareLinks(on: boolean): void {
    this.storage.write(SHARE_LINKS_KEY, on ? '1' : '0');
  }

  // Open terminal links with Choosy instead of Chrome (Mac). Off unless set.
  choosyLinks(): boolean {
    return this.storage.read(CHOOSY_LINKS_KEY) === '1';
  }

  setChoosyLinks(on: boolean): void {
    this.storage.write(CHOOSY_LINKS_KEY, on ? '1' : '0');
  }

  // The read-aloud speed; anything but an offered one reads as the voice's own.
  readAloudRate(): number {
    const rate = Number(this.storage.read(READ_ALOUD_RATE_KEY));
    return (READ_ALOUD_RATES as readonly number[]).includes(rate) ? rate : 1;
  }

  setReadAloudRate(rate: number): void {
    this.storage.write(READ_ALOUD_RATE_KEY, String(rate));
  }

  // Which voice reads a reply: the phone's, or ElevenLabs with the voice picked in Settings.
  readAloudVoice(): ReadAloudVoiceChoice {
    return parseReadAloudVoice(this.storage.read(READ_ALOUD_VOICE_KEY));
  }

  setReadAloudVoice(choice: ReadAloudVoiceChoice): void {
    this.storage.write(READ_ALOUD_VOICE_KEY, JSON.stringify(choice));
  }

  // The app's language; unset (or unknown) follows the phone.
  languageChoice(): LanguageChoice {
    return parseLanguageChoice(this.storage.read(LANGUAGE_KEY));
  }

  setLanguageChoice(choice: LanguageChoice): void {
    this.storage.write(LANGUAGE_KEY, choice);
  }

  // Global terminal font size (zoom). Unset, non-numeric, or out-of-range values fall back
  // to the default; valid values are clamped to the supported range.
  terminalFontSize(): number {
    const raw = this.storage.read(TERMINAL_FONT_SIZE_KEY);
    const parsed = raw === null ? NaN : Number(raw);
    return Number.isFinite(parsed) ? clampFontSize(parsed) : TERMINAL_FONT_DEFAULT;
  }

  setTerminalFontSize(size: number): void {
    this.storage.write(TERMINAL_FONT_SIZE_KEY, String(clampFontSize(size)));
  }

  // Keys a build before machine-held keys stored on the device. A dictation now uses only the
  // key its machine holds, so they are deleted rather than left readable at rest.
  forgetDeviceDictationKeys(): void {
    this.storage.remove(ELEVENLABS_API_KEY);
    this.storage.remove(OPENROUTER_API_KEY);
  }

  // The user's dictation presets, or the built-in defaults while they have not edited them.
  dictationPresets(): DictationPreset[] {
    return parsePresets(this.storage.read(DICTATION_PRESETS_KEY)) ?? [...DEFAULT_PRESETS];
  }

  // null goes back to the built-in defaults.
  setDictationPresets(presets: DictationPreset[] | null): void {
    this.storage.write(DICTATION_PRESETS_KEY, presets ? JSON.stringify(presets) : '');
  }

  currentPresetId(): string | null {
    return this.storage.read(DICTATION_PRESET_KEY) || null;
  }

  setCurrentPresetId(id: string): void {
    this.storage.write(DICTATION_PRESET_KEY, id);
  }

  private persist(machines: MachineConfig[]): void {
    this.storage.write(KEY, JSON.stringify(machines));
  }
}
