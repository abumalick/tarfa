import { afterEach, describe, it, expect, vi } from 'vitest';
import { setLanguage } from '../i18n.svelte';
import { render, screen, fireEvent } from '@testing-library/svelte';
import { tick } from 'svelte';
import CreateWorkspace from './CreateWorkspace.svelte';
import { reactive } from './reactive-fake.svelte';

function fakeStore(lastMachineId: string | null = null, over: Record<string, unknown> = {}) {
  return {
    machines: [
      { id: 'mac', name: 'Mac', addresses: ['wss://mac'], token: 't' },
      { id: 'pc', name: 'PC', addresses: ['wss://pc'], token: 't' },
    ],
    statuses: { mac: 'online', pc: 'online' } as Record<string, string>,
    recentPaths: {
      mac: ['/home/u/workspace/api'],
      pc: ['/home/u/projects/web'],
    },
    machineRoots: {} as Record<string, string[]>,
    machineLaunchers: {} as Record<string, { detected: string[]; custom: string[] }>,
    lastMachineId,
    requestCreate: vi.fn(),
    supportsBoxes: (_machineId: string) => false,
    supportsLead: (_machineId: string) => false,
    back: vi.fn(),
    ...over,
  };
}

function fakeStoreWithDefault(over: Record<string, unknown> = {}) {
  return {
    machines: [{ id: 'box', name: 'Box', addresses: ['wss://box'], token: 't', defaultPath: '/home/u/workspace' }],
    statuses: { box: 'online' } as Record<string, string>,
    recentPaths: { box: [] as string[] },
    // The agent's reported roots that drive the Browse picker.
    machineRoots: { box: ['/home/u/workspace'] } as Record<string, string[]>,
    machineLaunchers: {} as Record<string, { detected: string[]; custom: string[] }>,
    lastMachineId: 'box',
    requestCreate: vi.fn(),
    supportsBoxes: (_machineId: string) => false,
    supportsLead: (_machineId: string) => false,
    back: vi.fn(),
    // Folder-picker plumbing, exercised only when the Browse picker is opened.
    openFolderPicker: vi.fn(),
    closeFolderPicker: vi.fn(),
    pickerBrowse: vi.fn(),
    dirEntries: null as { path: string; subdirs: string[]; files: string[] } | null,
    browseError: null as string | null,
    ...over,
  };
}

function fakeStoreNoRoots() {
  return {
    machines: [{ id: 'mac', name: 'Mac', addresses: ['wss://mac'], token: 't' }],
    statuses: { mac: 'online' } as Record<string, string>,
    recentPaths: { mac: [] as string[] },
    machineRoots: {} as Record<string, string[]>,
    machineLaunchers: {} as Record<string, { detected: string[]; custom: string[] }>,
    lastMachineId: 'mac',
    requestCreate: vi.fn(),
    supportsBoxes: (_machineId: string) => false,
    supportsLead: (_machineId: string) => false,
    back: vi.fn(),
    openFolderPicker: vi.fn(),
    closeFolderPicker: vi.fn(),
    pickerBrowse: vi.fn(),
    dirEntries: null as { path: string; subdirs: string[]; files: string[] } | null,
    browseError: null as string | null,
  };
}

function fakeStoreWithDefaultAndRecents() {
  return {
    machines: [{ id: 'box', name: 'Box', addresses: ['wss://box'], token: 't', defaultPath: '/home/u/workspace' }],
    statuses: { box: 'online' } as Record<string, string>,
    recentPaths: { box: ['/home/u/workspace/scratch', '/other/place'] },
    machineRoots: {} as Record<string, string[]>,
    machineLaunchers: {} as Record<string, { detected: string[]; custom: string[] }>,
    lastMachineId: 'box',
    requestCreate: vi.fn(),
    supportsBoxes: (_machineId: string) => false,
    supportsLead: (_machineId: string) => false,
    back: vi.fn(),
  };
}

const create = () => screen.getByRole('button', { name: /^create$/i });

describe('CreateWorkspace', () => {
  it('creates a workspace from a recent path with the default command', async () => {
    const store = fakeStore();
    render(CreateWorkspace, { props: { store: store as never } });
    await fireEvent.click(screen.getByRole('button', { name: '/home/u/workspace/api' }));
    await fireEvent.click(create());
    expect(store.requestCreate).toHaveBeenCalledWith('mac', '/home/u/workspace/api', "claude --model 'opus[1m]'", false, false, false);
  });

  it('offers Run in a box for Claude on a machine with boxes, and sends it while shown', async () => {
    const store = fakeStoreNoRoots();
    store.supportsBoxes = (id: string) => id === 'mac';
    render(CreateWorkspace, { props: { store: store as never } });
    await fireEvent.input(screen.getByTestId('path'), { target: { value: '/p' } });
    await fireEvent.click(screen.getByRole('switch', { name: 'Run in a box' }));
    await fireEvent.click(create());
    expect(store.requestCreate).toHaveBeenLastCalledWith('mac', '/p', "claude --model 'opus[1m]'", false, true, false);
    await fireEvent.click(screen.getByRole('radio', { name: 'Bash' }));
    expect(screen.queryByRole('switch', { name: 'Run in a box' })).toBeNull();
    await fireEvent.click(create());
    expect(store.requestCreate).toHaveBeenLastCalledWith('mac', '/p', 'bash', false, false, false);
  });

  it('disables Create with a busy label while a create is pending', async () => {
    const store = { ...fakeStoreNoRoots(), creating: true };
    render(CreateWorkspace, { props: { store: store as never } });
    const button = screen.getByRole('button', { name: 'Starting…' });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.input(screen.getByTestId('path'), { target: { value: '/p' } });
    await fireEvent.submit(button.closest('form')!);
    expect(store.requestCreate).not.toHaveBeenCalled();
  });

  it('offers Make it the lead for an unboxed Claude, and sends it only while shown', async () => {
    const store = fakeStore();
    store.supportsBoxes = () => true;
    store.supportsLead = (id: string) => id === 'mac';
    render(CreateWorkspace, { props: { store: store as never } });
    const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await fireEvent.input(screen.getByTestId('path'), { target: { value: '/p' } });
    await fireEvent.click(screen.getByTestId('lead-switch'));
    await submit();
    expect(store.requestCreate).toHaveBeenLastCalledWith('mac', '/p', "claude --model 'opus[1m]'", false, false, true);
    await fireEvent.click(screen.getByTestId('box-switch'));
    expect(screen.queryByTestId('lead-switch')).toBeNull();
    await submit();
    expect(store.requestCreate).toHaveBeenLastCalledWith('mac', '/p', "claude --model 'opus[1m]'", false, true, false);
  });

  it('offers no box on a machine without boxes', () => {
    render(CreateWorkspace, { props: { store: fakeStoreNoRoots() as never } });
    expect(screen.queryByRole('switch', { name: 'Run in a box' })).toBeNull();
  });

  it('shows the create error inline when the agent rejects the path', () => {
    const store = { ...fakeStore(), createError: 'directory does not exist: /home/u/nope' };
    render(CreateWorkspace, { props: { store: store as never } });
    expect(screen.getByText(/directory does not exist: \/home\/u\/nope/)).toBeTruthy();
  });

  it('shows recent paths for the selected machine', async () => {
    const store = fakeStore();
    render(CreateWorkspace, { props: { store: store as never } });

    expect(screen.getByRole('button', { name: '/home/u/workspace/api' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '/home/u/projects/web' })).toBeNull();

    await fireEvent.click(screen.getByRole('radio', { name: 'PC' }));

    expect(screen.getByRole('button', { name: '/home/u/projects/web' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '/home/u/workspace/api' })).toBeNull();
  });

  it('preselects the last used machine and its most-recent path', async () => {
    const store = fakeStore('pc');
    render(CreateWorkspace, { props: { store: store as never } });
    expect((screen.getByRole('radio', { name: 'PC' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByPlaceholderText('/home/u/workspace/project') as HTMLInputElement).value).toBe(
      '/home/u/projects/web',
    );
    await fireEvent.click(create());
    expect(store.requestCreate).toHaveBeenCalledWith('pc', '/home/u/projects/web', "claude --model 'opus[1m]'", false, false, false);
  });

  it('defaults to the first machine and its recent path when none was used before', () => {
    const store = fakeStore(null);
    render(CreateWorkspace, { props: { store: store as never } });
    expect((screen.getByRole('radio', { name: 'Mac' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByPlaceholderText('/home/u/workspace/project') as HTMLInputElement).value).toBe(
      '/home/u/workspace/api',
    );
  });

  it('orders machine pills as the machines are configured, ignoring last-used for ordering', () => {
    const store = fakeStore('alpha', {
      machines: [
        { id: 'zeta', name: 'Zeta', addresses: ['wss://zeta'], token: 't' },
        { id: 'alpha', name: 'Alpha', addresses: ['wss://alpha'], token: 't' },
      ],
      statuses: { zeta: 'online', alpha: 'online' },
      recentPaths: {},
    });
    render(CreateWorkspace, { props: { store: store as never } });
    const radios = screen.getAllByRole('radio', { name: /Zeta|Alpha/ });
    expect(radios.map((r) => r.getAttribute('value'))).toEqual(['zeta', 'alpha']);
    expect((screen.getByRole('radio', { name: /Alpha/ }) as HTMLInputElement).checked).toBe(true);
  });

  it('shows machines still connecting as disabled pills and leaves out disabled machines', () => {
    const store = fakeStore(null, {
      machines: [
        { id: 'mac', name: 'Mac', addresses: ['wss://mac'], token: 't' },
        { id: 'pc', name: 'PC', addresses: ['wss://pc'], token: 't', enabled: false },
        { id: 'other', name: 'Other', addresses: ['wss://other'], token: 't' },
      ],
      statuses: { mac: 'online', pc: 'online', other: 'connecting' },
      recentPaths: {},
    });
    render(CreateWorkspace, { props: { store: store as never } });
    expect(screen.getByRole('radio', { name: 'Mac' })).toBeEnabled();
    expect(screen.queryByRole('radio', { name: /PC/ })).toBeNull();
    expect(screen.getByRole('radio', { name: /Other.*connecting/i })).toBeDisabled();
  });

  it('falls back to the first connected machine when the last-used one is not connected', () => {
    const store = fakeStore('pc', { statuses: { mac: 'online', pc: 'offline' }, recentPaths: {} });
    render(CreateWorkspace, { props: { store: store as never } });
    expect(screen.getByRole('radio', { name: /PC.*offline/i })).toBeDisabled();
    expect((screen.getByRole('radio', { name: 'Mac' }) as HTMLInputElement).checked).toBe(true);
    expect(create()).toBeEnabled();
  });

  it('still shows the picker with exactly one connected machine', () => {
    const store = fakeStoreWithDefault();
    render(CreateWorkspace, { props: { store: store as never } });
    expect((screen.getByRole('radio', { name: 'Box' }) as HTMLInputElement).checked).toBe(true);
  });

  it('shows a loader instead of the form while no machine is connected yet', () => {
    const store = fakeStore(null, { statuses: { mac: 'connecting', pc: 'offline' } });
    render(CreateWorkspace, { props: { store: store as never } });
    expect(screen.getByRole('radio', { name: /Mac/ })).toBeDisabled();
    expect(screen.getByRole('radio', { name: /PC/ })).toBeDisabled();
    expect(screen.getByText(/waiting for a machine to connect/i)).toBeTruthy();
    expect(screen.queryByTestId('path')).toBeNull();
    expect(screen.queryByRole('button', { name: /^create$/i })).toBeNull();
  });

  it('says so when there is no enabled machine at all', () => {
    const store = fakeStore(null, { machines: [] });
    render(CreateWorkspace, { props: { store: store as never } });
    expect(screen.getByText(/no machines/i)).toBeTruthy();
    expect(screen.queryByTestId('create-waiting')).toBeNull();
    expect(screen.queryByRole('button', { name: /^create$/i })).toBeNull();
  });

  it('fills in as machines connect, moving to the last-used one when it comes up', async () => {
    const store = reactive(fakeStore('pc', { statuses: { mac: 'connecting', pc: 'connecting' } }));
    render(CreateWorkspace, { props: { store: store as never } });
    expect(screen.getByTestId('create-waiting')).toBeTruthy();
    store.statuses.mac = 'online';
    await tick();
    expect((screen.getByRole('radio', { name: 'Mac' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('path') as HTMLInputElement).value).toBe('/home/u/workspace/api');
    store.statuses.pc = 'online';
    await tick();
    expect((screen.getByRole('radio', { name: 'PC' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('path') as HTMLInputElement).value).toBe('/home/u/projects/web');
    await fireEvent.click(create());
    expect(store.requestCreate).toHaveBeenCalledWith('pc', '/home/u/projects/web', "claude --model 'opus[1m]'", false, false, false);
  });

  it('keeps the machine the user picked when the last-used one connects later', async () => {
    const store = reactive(
      fakeStore('pc', {
        machines: [
          { id: 'mac', name: 'Mac', addresses: ['wss://mac'], token: 't' },
          { id: 'box', name: 'Box', addresses: ['wss://box'], token: 't' },
          { id: 'pc', name: 'PC', addresses: ['wss://pc'], token: 't' },
        ],
        statuses: { mac: 'online', box: 'online', pc: 'connecting' },
      }),
    );
    render(CreateWorkspace, { props: { store: store as never } });
    await fireEvent.click(screen.getByRole('radio', { name: 'Box' }));
    store.statuses.pc = 'online';
    await tick();
    expect((screen.getByRole('radio', { name: 'Box' }) as HTMLInputElement).checked).toBe(true);
  });

  it('stays on the machine the form is being filled for when the last-used one connects', async () => {
    const store = reactive(fakeStore('pc', { statuses: { mac: 'online', pc: 'connecting' } }));
    render(CreateWorkspace, { props: { store: store as never } });
    await fireEvent.input(screen.getByTestId('path'), { target: { value: '/home/u/workspace/typed' } });
    store.statuses.pc = 'online';
    await tick();
    expect((screen.getByRole('radio', { name: 'Mac' }) as HTMLInputElement).checked).toBe(true);
  });

  it('resolves a relative path against the machine default path', async () => {
    const store = fakeStoreWithDefault();
    render(CreateWorkspace, { props: { store: store as never } });
    await fireEvent.input(screen.getByTestId('path'), { target: { value: 'tarfa' } });
    await fireEvent.click(create());
    expect(store.requestCreate).toHaveBeenCalledWith('box', '/home/u/workspace/tarfa', "claude --model 'opus[1m]'", false, false, false);
  });

  it('still accepts an absolute path as an escape hatch when a default is set', async () => {
    const store = fakeStoreWithDefault();
    render(CreateWorkspace, { props: { store: store as never } });
    await fireEvent.input(screen.getByTestId('path'), { target: { value: '/elsewhere/repo' } });
    await fireEvent.click(create());
    expect(store.requestCreate).toHaveBeenCalledWith('box', '/elsewhere/repo', "claude --model 'opus[1m]'", false, false, false);
  });

  it('previews the resolved absolute path and labels the field relative to the default', async () => {
    const store = fakeStoreWithDefault();
    render(CreateWorkspace, { props: { store: store as never } });
    expect(screen.getByText(/relative to \/home\/u\/workspace/)).toBeInTheDocument();
    await fireEvent.input(screen.getByTestId('path'), { target: { value: 'tarfa' } });
    expect(screen.getByTestId('resolved-preview')).toHaveTextContent('/home/u/workspace/tarfa');
  });

  it('opens the default root when the path is left empty', async () => {
    const store = fakeStoreWithDefault();
    render(CreateWorkspace, { props: { store: store as never } });
    await fireEvent.click(create());
    expect(store.requestCreate).toHaveBeenCalledWith('box', '/home/u/workspace', "claude --model 'opus[1m]'", false, false, false);
  });

  it('shows no resolved preview when the machine has no default path', () => {
    const store = fakeStore();
    render(CreateWorkspace, { props: { store: store as never } });
    expect(screen.queryByTestId('resolved-preview')).toBeNull();
  });

  it('displays recent paths relative to the default, but sends the full absolute path', async () => {
    const store = fakeStoreWithDefaultAndRecents();
    render(CreateWorkspace, { props: { store: store as never } });

    // a child of the default is shown relative; a path outside it stays full
    expect(screen.getByRole('button', { name: 'scratch' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '/other/place' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '/home/u/workspace/scratch' })).toBeNull();

    await fireEvent.click(screen.getByRole('button', { name: 'scratch' }));
    await fireEvent.click(create());
    expect(store.requestCreate).toHaveBeenCalledWith('box', '/home/u/workspace/scratch', "claude --model 'opus[1m]'", false, false, false);
  });

  it('opens the picker and browses the machine single root', async () => {
    const store = fakeStoreWithDefault();
    render(CreateWorkspace, { props: { store: store as never } });
    await fireEvent.click(screen.getByRole('button', { name: /browse/i }));
    expect(store.openFolderPicker).toHaveBeenCalled();
    expect(store.pickerBrowse).toHaveBeenCalledWith('box', '/home/u/workspace');
  });

  it('fills the path relative to the default when a folder is picked', async () => {
    const store = fakeStoreWithDefault({ dirEntries: { path: '/home/u/workspace/tarfa', subdirs: [], files: [] } });
    render(CreateWorkspace, { props: { store: store as never } });
    await fireEvent.click(screen.getByRole('button', { name: /browse/i }));
    await fireEvent.click(screen.getByRole('button', { name: /use this folder/i }));
    // Back on the form: the input now holds the picked folder relative to the default.
    const pathInput = screen.getByTestId('path') as HTMLInputElement;
    expect(pathInput.value).toBe('tarfa');
    expect(screen.getByTestId('resolved-preview')).toHaveTextContent('/home/u/workspace/tarfa');
    await fireEvent.click(create());
    expect(store.requestCreate).toHaveBeenCalledWith('box', '/home/u/workspace/tarfa', "claude --model 'opus[1m]'", false, false, false);
  });

  it('fills an absolute path when the picked folder is outside the default', async () => {
    const store = fakeStoreWithDefault({
      machineRoots: { box: ['/home/u/workspace', '/srv/code'] },
      dirEntries: { path: '/srv/code', subdirs: [], files: [] },
    });
    render(CreateWorkspace, { props: { store: store as never } });
    await fireEvent.click(screen.getByRole('button', { name: /browse/i }));
    // Several roots → roots list; enter the one outside the default, then pick it.
    await fireEvent.click(screen.getByRole('button', { name: '/srv/code' }));
    await fireEvent.click(screen.getByRole('button', { name: /use this folder/i }));
    expect((screen.getByTestId('path') as HTMLInputElement).value).toBe('/srv/code');
  });

  it('disables Browse when the machine reports no roots', () => {
    const store = fakeStoreNoRoots();
    render(CreateWorkspace, { props: { store: store as never } });
    expect(screen.getByRole('button', { name: /browse/i })).toBeDisabled();
  });

  it('refills the path with the new machine recent when switching, until edited', async () => {
    const store = fakeStore('mac');
    render(CreateWorkspace, { props: { store: store as never } });
    const pathInput = screen.getByPlaceholderText('/home/u/workspace/project') as HTMLInputElement;
    expect(pathInput.value).toBe('/home/u/workspace/api');

    await fireEvent.click(screen.getByRole('radio', { name: 'PC' }));
    expect(pathInput.value).toBe('/home/u/projects/web');

    // once the user types a path, switching machine no longer overrides it
    await fireEvent.input(pathInput, { target: { value: '/custom/path' } });
    await fireEvent.click(screen.getByRole('radio', { name: 'Mac' }));
    expect(pathInput.value).toBe('/custom/path');
  });

  // --- command & model radios ---

  it('defaults to Claude + Opus and sends the quoted model flag', async () => {
    const store = fakeStoreWithDefault();
    render(CreateWorkspace, { props: { store: store as never } });
    expect((screen.getByRole('radio', { name: 'Claude' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('radio', { name: 'Opus' }) as HTMLInputElement).checked).toBe(true);
    await fireEvent.click(create());
    expect(store.requestCreate).toHaveBeenCalledWith('box', '/home/u/workspace', "claude --model 'opus[1m]'", false, false, false);
  });

  it('sends the chosen Claude model', async () => {
    const store = fakeStoreWithDefault();
    render(CreateWorkspace, { props: { store: store as never } });
    await fireEvent.click(screen.getByRole('radio', { name: 'Sonnet' }));
    await fireEvent.click(create());
    expect(store.requestCreate).toHaveBeenCalledWith('box', '/home/u/workspace', "claude --model 'sonnet[1m]'", false, false, false);
  });

  it('runs Codex with its default model, then the chosen one', async () => {
    const store = fakeStoreWithDefault();
    render(CreateWorkspace, { props: { store: store as never } });
    await fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
    await fireEvent.click(create());
    expect(store.requestCreate).toHaveBeenLastCalledWith('box', '/home/u/workspace', "codex --no-daemon --model 'gpt-6.1-sol'", false, false, false);
    await fireEvent.click(screen.getByRole('radio', { name: 'gpt-6-astra' }));
    await fireEvent.click(create());
    expect(store.requestCreate).toHaveBeenLastCalledWith('box', '/home/u/workspace', "codex --no-daemon --model 'gpt-6-astra'", false, false, false);
  });

  it('offers the lighter Codex model', async () => {
    const store = fakeStoreWithDefault();
    render(CreateWorkspace, { props: { store: store as never } });
    await fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
    await fireEvent.click(screen.getByRole('radio', { name: 'gpt-6-luna' }));
    await fireEvent.click(create());
    expect(store.requestCreate).toHaveBeenLastCalledWith('box', '/home/u/workspace', "codex --no-daemon --model 'gpt-6-luna'", false, false, false);
  });

  it('runs Bash with no model flag and shows no model options', async () => {
    const store = fakeStoreWithDefault();
    render(CreateWorkspace, { props: { store: store as never } });
    await fireEvent.click(screen.getByRole('radio', { name: 'Bash' }));
    expect(screen.queryByRole('radio', { name: 'Opus' })).toBeNull();
    await fireEvent.click(create());
    expect(store.requestCreate).toHaveBeenCalledWith('box', '/home/u/workspace', 'bash', false, false, false);
  });

  it('resets the model back to Opus when switching command away and back', async () => {
    const store = fakeStoreWithDefault();
    render(CreateWorkspace, { props: { store: store as never } });
    await fireEvent.click(screen.getByRole('radio', { name: 'Sonnet' }));
    await fireEvent.click(screen.getByRole('radio', { name: 'Codex' }));
    await fireEvent.click(screen.getByRole('radio', { name: 'Claude' }));
    expect((screen.getByRole('radio', { name: 'Opus' }) as HTMLInputElement).checked).toBe(true);
    await fireEvent.click(create());
    expect(store.requestCreate).toHaveBeenLastCalledWith('box', '/home/u/workspace', "claude --model 'opus[1m]'", false, false, false);
  });

  it('always opens at Claude + Opus, ignoring any remembered command', () => {
    const store = fakeStoreWithDefault({ lastCommand: 'codex' });
    render(CreateWorkspace, { props: { store: store as never } });
    expect((screen.getByRole('radio', { name: 'Claude' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('radio', { name: 'Opus' }) as HTMLInputElement).checked).toBe(true);
  });

  it('reveals a custom command field (hidden by default) and sends the trimmed typed value', async () => {
    const store = fakeStoreWithDefault();
    render(CreateWorkspace, { props: { store: store as never } });
    expect(screen.queryByTestId('custom-command')).toBeNull();
    await fireEvent.click(screen.getByRole('radio', { name: /custom/i }));
    await fireEvent.input(screen.getByTestId('custom-command'), { target: { value: '  claude --resume  ' } });
    await fireEvent.click(create());
    expect(store.requestCreate).toHaveBeenCalledWith('box', '/home/u/workspace', 'claude --resume', true, false, false);
  });

  it('does not create when Custom is selected but the command is empty', async () => {
    const store = fakeStoreWithDefault();
    render(CreateWorkspace, { props: { store: store as never } });
    await fireEvent.click(screen.getByRole('radio', { name: /custom/i }));
    await fireEvent.click(create());
    expect(store.requestCreate).not.toHaveBeenCalled();
  });
});

describe('CreateWorkspace launchers', () => {
  const reply = (detected: string[], custom: string[]) => ({
    machineLaunchers: { box: { detected, custom } },
  });

  it('offers only what the machine has, Claude first, and a remembered command', () => {
    const store = fakeStoreWithDefault(reply(['claude'], ['pi']));
    render(CreateWorkspace, { props: { store: store as never } });
    expect(screen.getByRole('radio', { name: 'Claude' })).toBeChecked();
    expect(screen.queryByRole('radio', { name: 'Codex' })).toBeNull();
    expect(screen.getByRole('radio', { name: 'Bash' })).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'pi' })).toBeTruthy();
  });

  it('preselects the first option when Claude is not installed', () => {
    const store = fakeStoreWithDefault(reply([], []));
    render(CreateWorkspace, { props: { store: store as never } });
    expect(screen.getByRole('radio', { name: 'Bash' })).toBeChecked();
  });

  it('launches a remembered command as typed, without remembering it again', async () => {
    const store = fakeStoreWithDefault(reply(['claude'], ['pi']));
    render(CreateWorkspace, { props: { store: store as never } });
    await fireEvent.click(screen.getByRole('radio', { name: 'pi' }));
    expect(screen.queryByRole('radio', { name: 'Opus' })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(store.requestCreate).toHaveBeenCalledWith('box', '/home/u/workspace', 'pi', false, false, false);
  });

  it('forgets a remembered command', async () => {
    const forgetLauncher = vi.fn();
    const store = fakeStoreWithDefault({ ...reply(['claude'], ['pi']), forgetLauncher });
    render(CreateWorkspace, { props: { store: store as never } });
    await fireEvent.click(screen.getByRole('button', { name: 'Forget pi' }));
    expect(forgetLauncher).toHaveBeenCalledWith('box', 'pi');
  });
});

describe('CreateWorkspace — French', () => {
  afterEach(() => setLanguage('en'));

  it('titles the form in French', () => {
    setLanguage('fr');
    render(CreateWorkspace, { props: { store: fakeStore() as never } });
    expect(screen.getByText('Nouvel espace de travail')).toBeInTheDocument();
  });
});
