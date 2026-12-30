import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import { SvelteSet } from 'svelte/reactivity';
import WorkspaceList from './WorkspaceList.svelte';
import { deriveHomeView, type HomeView } from '../core/home-view';
import { setLanguage } from '../i18n.svelte';
import { LONG_PRESS_MS } from './long-press';

const AGENT_KEY = 'A'.repeat(42) + 'Q';

function fakeStore(
  workspaces: unknown[],
  entries: { id: string; name?: string; enabled?: boolean; defaultPath?: string }[] = [
    { id: 'mac', name: 'Mac' },
  ],
  active: unknown = null,
  homeView?: HomeView,
  folderFilter: string[] = [],
  folderHidden: string[] = [],
  folderFilterMode: 'only' | 'hide' = 'only',
) {
  const machines = entries.map((m) => ({ agentKey: AGENT_KEY, addresses: ['wss://m/'], ...m }));
  const statuses: Record<string, string> = { mac: 'online' };
  return {
    workspaces,
    machines,
    listedMachines: machines.map((m) => m.id),
    active,
    statuses,
    refusals: [] as Array<{ id: string; message: string }>,
    homeView:
      homeView ??
      deriveHomeView({
        enabledMachineCount: machines.filter((m) => m.enabled !== false).length,
        anyOnline: machines.some((m) => m.enabled !== false && statuses[m.id] === 'online'),
        workspaceCount: workspaces.length,
        graceElapsed: true,
        listsPending: false,
      }),
    open: vi.fn(),
    supportsStages: () => false,
    goCreate: vi.fn(),
    goSettings: vi.fn(),
    reconnectAll: vi.fn(),
    unattachedBrowserSessions: () => [] as { connectionId: string; name: string }[],
    openBrowserView: vi.fn(),
    browserSessions: {} as Record<string, { name: string }[]>,
    supportsBrowser: (_connectionId: string) => false,
    folderFilter,
    setFolderFilter: vi.fn(),
    folderHidden,
    folderFilterMode,
    setFolderHidden: vi.fn(),
    setFolderFilterMode: vi.fn(),
    machineStats: {} as Record<string, unknown>,
    grantAsks: [] as unknown[],
    oomKillsSince: (_machineId: string) => 0,
    parkedExpanded: false,
    groupByProject: false,
    toggleParked: vi.fn(),
    ended: {} as Record<string, unknown[]>,
    endedExpanded: false,
    toggleEnded: vi.fn(),
    resumeEnded: vi.fn(),
    expandedParents: new SvelteSet<string>(),
    toggleChildren(key: string) {
      if (!this.expandedParents.delete(key)) this.expandedParents.add(key);
    },
    stagesView: false,
    projectColorOf: (_ws: unknown): string | null => null,
    folderColor: (_key: string): string | null => null,
    projectChips: [] as { label: string; color: string }[],
    pickedProjects: [] as string[],
    togglePickedProject: vi.fn(),
    togglePickedFolder: vi.fn(),
    clearPickedProjects: vi.fn(),
    isHiddenByChips: (_ws: unknown) => false,
    hiddenNeedingYou: 0,
    collapsedStages: new SvelteSet<string>(),
    toggleStage(name: string) {
      if (!this.collapsedStages.delete(name)) this.collapsedStages.add(name);
    },
  };
}

const loadStats = {
  cpuPercent: 12,
  memory: { usedBytes: 17_179_869_184, totalBytes: 31_138_512_896 },
  swapUsedBytes: 0,
  limit: { usedBytes: 16_451_035_136, totalBytes: 18_253_611_008, stallPercent: 0 },
};

const ws = {
  machineId: 'mac', id: 'perch-a', name: 'api', projectPath: '/home/u/workspace/api',
  command: 'claude', createdAt: 0, lastActivityAt: 0, status: 'needs-feedback',
};

const wsUbuntu = { ...ws, machineId: 'ubuntu', id: 'perch-b', name: 'web' };

describe('WorkspaceList machine load', () => {
  it('shows the load strip for a machine that reports one', () => {
    const store = fakeStore([ws]);
    store.machineStats = { mac: loadStats };
    render(WorkspaceList, { props: { store: store as never } });
    expect(screen.getByTestId('machine-load')).toBeInTheDocument();
  });

  it('shows nothing for a machine that reports no load', () => {
    render(WorkspaceList, { props: { store: fakeStore([ws]) as never } });
    expect(screen.queryByTestId('machine-load')).toBeNull();
  });

  // A machine with load but no sessions yet is exactly when one looks at the figures.
  it('shows the strip on the empty-list screen too', () => {
    const store = fakeStore([]);
    store.machineStats = { mac: loadStats };
    render(WorkspaceList, { props: { store: store as never } });
    expect(screen.getByTestId('home-create')).toBeInTheDocument();
    expect(screen.getByTestId('machine-load')).toBeInTheDocument();
  });

  // The store owns the per-connection kill baseline, so the strip only reflects a kill if
  // the list actually hands it over — wiring it is the whole of this path.
  it('passes the machine kill count through to the strip', () => {
    const store = fakeStore([ws]);
    store.machineStats = { mac: loadStats };
    store.oomKillsSince = (machineId: string) => (machineId === 'mac' ? 1 : 0);
    render(WorkspaceList, { props: { store: store as never } });
    expect(screen.getByTestId('machine-load').dataset.band).toBe('alert');
  });

  // Same rule as the workspace rows: naming the machine only earns its space when there
  // is more than one to tell apart.
  it('names the machine only when several are enabled', () => {
    const store = fakeStore([ws], [{ id: 'mac', name: 'Mac' }, { id: 'ubuntu', name: 'Mini' }]);
    store.machineStats = { mac: loadStats };
    render(WorkspaceList, { props: { store: store as never } });
    expect(screen.getByTestId('machine-load-name').textContent).toContain('Mac');
  });
});

describe('WorkspaceList', () => {
  it('renders the create (empty) state when a machine is online with no workspaces', () => {
    render(WorkspaceList, { props: { store: fakeStore([]) as never } });
    expect(screen.getByText(/no workspaces/i)).toBeInTheDocument();
  });

  it('prompts to add a machine when none are configured', async () => {
    const store = fakeStore([], [], null, 'add-machine');
    render(WorkspaceList, { props: { store: store as never } });
    expect(screen.getByTestId('home-add-machine')).toBeInTheDocument();
    expect(screen.queryByText(/no workspaces/i)).not.toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: /add a machine/i }));
    expect(store.goSettings).toHaveBeenCalled();
  });

  it('links "What is Tarfa?" from the empty home screen, in the app language', () => {
    render(WorkspaceList, { props: { store: fakeStore([], [], null, 'add-machine') as never } });
    expect(screen.getByRole('link', { name: 'What is Tarfa?' }).getAttribute('href')).toBe('/about');
  });

  it('links the French page when the app speaks French', () => {
    setLanguage('fr');
    try {
      render(WorkspaceList, { props: { store: fakeStore([], [], null, 'add-machine') as never } });
      expect(screen.getByRole('link', { name: 'Qu’est-ce que Tarfa ?' }).getAttribute('href')).toBe('/fr/about');
    } finally {
      setLanguage('en');
    }
  });

  it('says using the app accepts its terms and privacy notice, with links to both', () => {
    render(WorkspaceList, { props: { store: fakeStore([], [], null, 'add-machine') as never } });
    expect(screen.getByTestId('legal-accept').textContent).toMatch(/by using tarfa you accept/i);
    expect(screen.getByRole('link', { name: 'Terms of use' })).toHaveAttribute('href', '/terms');
    expect(screen.getByRole('link', { name: 'Privacy notice' })).toHaveAttribute('href', '/privacy');
  });

  it('shows a loading screen while connecting', () => {
    render(WorkspaceList, { props: { store: fakeStore([], [], null, 'connecting') as never } });
    expect(screen.getByTestId('home-connecting')).toBeInTheDocument();
    expect(screen.getByText(/connecting/i)).toBeInTheDocument();
  });

  it('shows a calm reconnecting screen (no scary message, no button) for a known-reachable machine', () => {
    render(WorkspaceList, { props: { store: fakeStore([], [], null, 'reconnecting') as never } });
    expect(screen.getByTestId('home-reconnecting')).toBeInTheDocument();
    expect(screen.getByText(/reconnecting/i)).toBeInTheDocument();
    expect(screen.queryByText(/can't reach/i)).not.toBeInTheDocument();
    expect(screen.queryByTestId('reconnect-home')).not.toBeInTheDocument();
  });

  it('shows the unreachable screen and reconnects on tap', async () => {
    const store = fakeStore([], [], null, 'unreachable');
    render(WorkspaceList, { props: { store: store as never } });
    expect(screen.getByTestId('home-unreachable')).toBeInTheDocument();
    expect(screen.getByText(/each machine's agent is running/i)).toBeInTheDocument();
    expect(screen.queryByTestId('local-network-hint')).not.toBeInTheDocument();
    await fireEvent.click(screen.getByTestId('reconnect-home'));
    expect(store.reconnectAll).toHaveBeenCalled();
  });

  // Chrome asks once before a page may open a tailnet address; a "Block" makes every such
  // address fail like an unreachable one, and nothing else tells the owner.
  it('on Android, says how to allow local network access', () => {
    const ua = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Linux; Android 15) Chrome/156.0');
    try {
      render(WorkspaceList, { props: { store: fakeStore([], [], null, 'unreachable') as never } });
      expect(screen.getByTestId('local-network-hint')).toHaveTextContent('Site settings → Local network access');
    } finally {
      ua.mockRestore();
    }
  });

  it('says why a machine refused this phone instead of blaming the network', () => {
    const store = fakeStore([], [], null, 'unreachable');
    store.refusals = [{ id: 'mac', message: 'This pairing code has expired — run `tarfa pair` on Mac for a new one' }];
    render(WorkspaceList, { props: { store: store as never } });
    expect(screen.getByTestId('home-refusal')).toHaveTextContent('This pairing code has expired');
    expect(screen.queryByText(/each machine's agent is running/i)).not.toBeInTheDocument();
  });

  it('renders workspaces and opens one on tap', async () => {
    const store = fakeStore([ws]);
    render(WorkspaceList, { props: { store: store as never } });
    expect(screen.getByText('api')).toBeInTheDocument();
    await fireEvent.click(screen.getByText('api'));
    expect(store.open).toHaveBeenCalledWith(ws);
  });

  it('renders a Blocked badge for a workspace with the blocked status', () => {
    const blockedWs = { ...ws, id: 'perch-c', name: 'parked', status: 'blocked' };
    render(WorkspaceList, { props: { store: fakeStore([blockedWs]) as never } });
    expect(screen.getByText('Blocked')).toBeInTheDocument();
    expect(screen.queryByText('Needs you')).not.toBeInTheDocument();
  });

  it('marks a workspace whose box waits for a grant decision, and only that one', () => {
    const other = { ...ws, id: 'perch-c', name: 'other' };
    const store = fakeStore([ws, other]);
    store.grantAsks = [{ machineId: ws.machineId, request: { workspaceId: ws.id } }];
    render(WorkspaceList, { props: { store: store as never } });
    expect(screen.getAllByTestId('grant-waiting')).toHaveLength(1);
    expect(screen.getByTestId('grant-waiting')).toHaveTextContent('Asks for access');
  });

  it('triggers create and settings', async () => {
    const store = fakeStore([]);
    render(WorkspaceList, { props: { store: store as never } });
    await fireEvent.click(screen.getByRole('button', { name: /new/i }));
    await fireEvent.click(screen.getByRole('button', { name: /settings/i }));
    expect(store.goCreate).toHaveBeenCalled();
    expect(store.goSettings).toHaveBeenCalled();
  });

  it('shows the build-slug badge when a non-main build is served', () => {
    render(WorkspaceList, { props: { store: fakeStore([]) as never, buildLabel: 'feat-x' } });
    expect(screen.getByText('feat-x')).toBeInTheDocument();
  });

  it('titles the home screen with the app name the build installs as', () => {
    render(WorkspaceList, { props: { store: fakeStore([]) as never, appName: 'Tarfa Dev' } });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Tarfa Dev');
  });

  it('hides the badge for the main build', () => {
    render(WorkspaceList, { props: { store: fakeStore([]) as never, buildLabel: 'main' } });
    expect(screen.queryByText('main')).not.toBeInTheDocument();
  });

  it('shows the machine name when more than one machine is enabled', () => {
    const machines = [
      { id: 'mac', name: 'Mac' },
      { id: 'ubuntu', name: 'Ubuntu PC' },
    ];
    render(WorkspaceList, { props: { store: fakeStore([ws], machines) as never } });
    expect(screen.getByText('Mac')).toBeInTheDocument();
  });

  it('does not count an entry it cannot connect as another machine', () => {
    const store = fakeStore([ws], [{ id: 'mac', name: 'Mac' }]);
    store.machines.push({ id: 'old', name: 'Old box', agentKey: '', addresses: ['wss://old/'] });
    render(WorkspaceList, { props: { store: store as never } });
    expect(screen.queryByText('Mac')).toBeNull();
  });

  it('shows each workspace its own machine, not every machine', () => {
    const machines = [
      { id: 'mac', name: 'Mac' },
      { id: 'ubuntu', name: 'Ubuntu PC' },
    ];
    render(WorkspaceList, { props: { store: fakeStore([ws], machines) as never } });
    expect(screen.getByText('Mac')).toBeInTheDocument();
    expect(screen.queryByText('Ubuntu PC')).not.toBeInTheDocument();
  });

  it('hides the machine name when only one machine is enabled', () => {
    const machines = [{ id: 'mac', name: 'Mac' }];
    render(WorkspaceList, { props: { store: fakeStore([ws], machines) as never } });
    expect(screen.queryByText('Mac')).not.toBeInTheDocument();
  });

  it('counts only enabled machines, not all configured ones', () => {
    const machines = [
      { id: 'mac', name: 'Mac' },
      { id: 'ubuntu', name: 'Ubuntu PC', enabled: false },
    ];
    render(WorkspaceList, { props: { store: fakeStore([ws], machines) as never } });
    expect(screen.queryByText('Mac')).not.toBeInTheDocument();
  });

  it('shows the path relative to the machine default folder when set', () => {
    const machines = [{ id: 'mac', name: 'Mac', defaultPath: '/home/u/workspace' }];
    const w = { ...ws, name: 'dash', projectPath: '/home/u/workspace/dashboard' };
    render(WorkspaceList, { props: { store: fakeStore([w], machines) as never } });
    expect(screen.getByText('dashboard')).toBeInTheDocument();
    expect(screen.queryByText('/home/u/workspace/dashboard')).not.toBeInTheDocument();
  });

  it('shows the full path when the machine has no default folder', () => {
    render(WorkspaceList, { props: { store: fakeStore([ws]) as never } });
    expect(screen.getByText('/home/u/workspace/api')).toBeInTheDocument();
  });

  it('marks the active workspace row as current (sidebar highlight)', () => {
    render(WorkspaceList, {
      props: { store: fakeStore([ws, wsUbuntu], [{ id: 'mac', name: 'Mac' }], ws) as never },
    });
    expect(screen.getByText('api').closest('button')).toHaveAttribute('aria-current', 'true');
    expect(screen.getByText('web').closest('button')).not.toHaveAttribute('aria-current');
  });

  it('puts the folder line first and the terminal title on the second line', () => {
    const { container } = render(WorkspaceList, { props: { store: fakeStore([ws]) as never } });
    const [folderLine, titleLine] = [...container.querySelector('.body')!.children];
    expect(folderLine).toHaveClass('path-line');
    expect(folderLine!.querySelector('.path')).toHaveTextContent('/home/u/workspace/api');
    expect(titleLine).toHaveClass('name-line');
    expect(titleLine!.querySelector('.name')).toHaveTextContent('api');
  });

  it('renders the machine pill after the folder, on the folder line', () => {
    const machines = [
      { id: 'mac', name: 'Mac' },
      { id: 'ubuntu', name: 'Ubuntu PC' },
    ];
    const { container } = render(WorkspaceList, { props: { store: fakeStore([ws], machines) as never } });
    const folderLine = container.querySelector('.path-line')!;
    const kids = [...folderLine.children];
    const pathIdx = kids.findIndex((c) => c.classList.contains('path'));
    const machineIdx = kids.findIndex((c) => c.classList.contains('machine'));
    expect(machineIdx).toBeGreaterThan(pathIdx);
    expect(kids[machineIdx]).toHaveTextContent('Mac');
  });

  it('lists unattached browser sessions and opens the viewer on tap', async () => {
    const store = fakeStore([ws]);
    store.unattachedBrowserSessions = () => [{ connectionId: 'mac', name: 'github' }];
    render(WorkspaceList, { props: { store: store as never } });
    expect(screen.getByText(/browser sessions/i)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: /github/i }));
    expect(store.openBrowserView).toHaveBeenCalledWith('mac', 'github');
  });

  it('hides the browser sessions section when every session is attached', () => {
    render(WorkspaceList, { props: { store: fakeStore([ws]) as never } });
    expect(screen.queryByText(/browser sessions/i)).toBeNull();
  });

  it('does not render a status dot', () => {
    const { container } = render(WorkspaceList, { props: { store: fakeStore([ws]) as never } });
    expect(container.querySelector('.dot')).toBeNull();
  });

  it('puts the status badge and chevron on the first line, leaving the title its own line', () => {
    const { container } = render(WorkspaceList, { props: { store: fakeStore([ws]) as never } });
    const folderLine = container.querySelector('.path-line')!;
    expect(folderLine.querySelector('.badge')).toHaveTextContent('Needs you');
    expect(folderLine.querySelector('.chev')).not.toBeNull();
    const titleLine = container.querySelector('.name-line')!;
    expect(titleLine.querySelector('.badge')).toBeNull();
    expect(titleLine.querySelector('.chev')).toBeNull();
    expect(titleLine).toHaveTextContent('api');
  });

  it('applies a persisted folder filter on first render', () => {
    const wsApi = { ...ws };
    const wsWeb = { ...ws, id: 'perch-b', name: 'web', projectPath: '/home/u/workspace/web' };
    const store = fakeStore(
      [wsApi, wsWeb],
      [{ id: 'mac', name: 'Mac' }],
      null,
      undefined,
      ['/home/u/workspace/api'],
    );
    const { container } = render(WorkspaceList, { props: { store: store as never } });
    expect(container.querySelectorAll('.row')).toHaveLength(1);
  });

  it('counts the workspaces the filter shows out of all of them, in the filter', () => {
    const wsWeb = { ...ws, id: 'perch-b', name: 'web', projectPath: '/home/u/workspace/web' };
    const wsParked = { ...wsWeb, id: 'perch-c', status: 'parked' };
    const store = fakeStore([ws, wsWeb, wsParked], [{ id: 'mac', name: 'Mac' }], null, undefined, [
      '/home/u/workspace/web',
    ]);
    render(WorkspaceList, { props: { store: store as never } });
    expect(screen.getByTestId('workspace-count')).toHaveTextContent('2 / 3');
    expect(screen.getByText('2 of 3 workspaces shown')).toBeInTheDocument();
  });

  it('shows no count with a single project, where there is no filter', () => {
    render(WorkspaceList, { props: { store: fakeStore([ws, { ...ws, id: 'perch-b' }]) as never } });
    expect(screen.queryByTestId('workspace-count')).not.toBeInTheDocument();
  });

  it('does not wipe a persisted filter while the workspace list has not loaded yet', () => {
    // Right after a reload, store.workspaces starts empty until the agent's async `list`
    // reply arrives — that must not look like "the selected folder vanished".
    const store = fakeStore([], [{ id: 'mac', name: 'Mac' }], null, undefined, [
      '/home/u/workspace/api',
    ]);
    store.listedMachines = [];
    render(WorkspaceList, { props: { store: store as never } });
    expect(store.setFolderFilter).not.toHaveBeenCalled();
  });

  it("does not wipe a filter on one machine's folder while another machine has not listed", () => {
    const store = fakeStore(
      [ws],
      [{ id: 'mac', name: 'Mac' }, { id: 'ubuntu', name: 'Ubuntu' }],
      null,
      undefined,
      ['/home/u/workspace/web'],
    );
    store.listedMachines = ['mac'];
    render(WorkspaceList, { props: { store: store as never } });
    expect(store.setFolderFilter).not.toHaveBeenCalled();
  });

  it('toggling a folder pill persists the selection through the store', async () => {
    // jsdom has no Web Animations API; force motionDuration() to 0 so the removed row's
    // out:slide transition takes Svelte's no-op fast path instead of calling element.animate().
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      addEventListener() {},
      removeEventListener() {},
    }));
    const wsApi = { ...ws };
    const wsWeb = { ...ws, id: 'perch-b', name: 'web', projectPath: '/home/u/workspace/web' };
    const store = fakeStore([wsApi, wsWeb]);
    render(WorkspaceList, { props: { store: store as never } });
    await fireEvent.click(screen.getByLabelText(/filter by project/i));
    const pill = screen.getByRole('checkbox', { name: /api/i });
    await fireEvent.click(pill);
    expect(store.setFolderFilter).toHaveBeenCalledWith(['/home/u/workspace/api']);
    vi.unstubAllGlobals();
  });

  it('announces a shared file generically, with a thumbnail for an image', () => {
    const createObjectURL = vi.fn((_blob: Blob) => 'blob:preview');
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    const store = {
      ...fakeStore([ws]),
      pendingSharedFile: { name: 'photo.png', bytes: new Uint8Array([1, 2]) },
    };
    render(WorkspaceList, { props: { store: store as never } });
    expect(screen.getByTestId('shared-file-banner')).toHaveTextContent(
      '1 file ready — open a session to attach it',
    );
    expect(screen.getByAltText(/shared preview/i)).toBeInTheDocument();
    // The blob must carry the MIME, or the <img> has nothing to decode with.
    expect(createObjectURL).toHaveBeenCalledWith(expect.objectContaining({ type: 'image/png' }));
    vi.unstubAllGlobals();
  });

  // A non-image blob in an <img> renders a broken-image icon, so the thumbnail must be
  // image-only now that any file type can be shared in.
  it('shows no thumbnail for a shared non-image file', () => {
    const store = {
      ...fakeStore([ws]),
      pendingSharedFile: { name: 'bundle.zip', bytes: new Uint8Array([0x50, 0x4b]) },
    };
    render(WorkspaceList, { props: { store: store as never } });
    expect(screen.getByTestId('shared-file-banner')).toBeInTheDocument();
    expect(screen.queryByAltText(/shared preview/i)).toBeNull();
  });
});

describe('WorkspaceList workspace id', () => {
  // Claude Code names a session after its topic, so its name cannot stand in for the id.
  it('shows the workspace id, not the Claude session name', () => {
    render(WorkspaceList, {
      store: fakeStore([{ ...ws, id: 'api-1', agentAddress: 'Rapid disk space consumption' }]) as never,
    });
    expect(screen.getByTestId('workspace-id').textContent).toMatch(/^api-1$/);
    expect(screen.queryByText('Rapid disk space consumption')).not.toBeInTheDocument();
  });

  it('shows the id of a workspace that runs no Claude session', () => {
    render(WorkspaceList, { store: fakeStore([{ ...ws, id: 'api-2' }]) as never });
    expect(screen.getByTestId('workspace-id').textContent).toMatch(/^api-2$/);
  });

  // An id is only unique on its machine, so it sits right after the machine pill.
  it('places the id after the machine pill on the first line', () => {
    const store = fakeStore(
      [ws],
      [
        { id: 'mac', name: 'Mac' },
        { id: 'ubuntu', name: 'Ubuntu' },
      ],
    );
    render(WorkspaceList, { store: store as never });
    const machine = screen.getByText('Mac');
    const id = screen.getByTestId('workspace-id');
    expect(machine.compareDocumentPosition(id) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(id.parentElement).toBe(machine.parentElement);
  });

  it('prunes a vanished folder from the inactive selection too', () => {
    // Pruning is symmetric by decision: a folder with no sessions left under it leaves BOTH
    // selections, so the semantics don't depend on which mode was active when it went quiet.
    const store = fakeStore([{ ...ws }], [{ id: 'mac', name: 'Mac' }], null, undefined, [], ['/home/u/workspace/gone'], 'only');
    render(WorkspaceList, { props: { store: store as never } });
    expect(store.setFolderHidden).toHaveBeenCalledWith([]);
  });

  it('hides the selected folder in hide mode', () => {
    const wsApi = { ...ws };
    const wsWeb = { ...ws, id: 'perch-b', name: 'web', projectPath: '/home/u/workspace/web' };
    const store = fakeStore([wsApi, wsWeb], [{ id: 'mac', name: 'Mac' }], null, undefined, [], ['/home/u/workspace/api'], 'hide');
    const { container } = render(WorkspaceList, { props: { store: store as never } });
    const rows = container.querySelectorAll('.row');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('web');
  });

  it('toggling a folder in hide mode persists to the hidden selection', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      addEventListener() {},
      removeEventListener() {},
    }));
    const wsApi = { ...ws };
    const wsWeb = { ...ws, id: 'perch-b', name: 'web', projectPath: '/home/u/workspace/web' };
    const store = fakeStore([wsApi, wsWeb], [{ id: 'mac', name: 'Mac' }], null, undefined, [], [], 'hide');
    render(WorkspaceList, { props: { store: store as never } });
    await fireEvent.click(screen.getByLabelText(/filter by project/i));
    await fireEvent.click(screen.getByRole('checkbox', { name: /api/i }));
    expect(store.setFolderHidden).toHaveBeenCalledWith(['/home/u/workspace/api']);
    expect(store.setFolderFilter).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('switching mode persists through the store', async () => {
    const store = fakeStore([ws, { ...ws, id: 'perch-b', projectPath: '/home/u/workspace/web' }]);
    render(WorkspaceList, { props: { store: store as never } });
    await fireEvent.click(screen.getByLabelText(/filter by project/i));
    await fireEvent.click(screen.getByRole('radio', { name: /^hide$/i }));
    expect(store.setFolderFilterMode).toHaveBeenCalledWith('hide');
  });

  it('explains an empty list caused by the filter instead of showing nothing', async () => {
    // Reachable only in hide mode: hide every project and the list is empty while sessions
    // exist, which the "No workspaces yet" view does not cover.
    const wsApi = { ...ws };
    const wsWeb = { ...ws, id: 'perch-b', name: 'web', projectPath: '/home/u/workspace/web' };
    const store = fakeStore(
      [wsApi, wsWeb],
      [{ id: 'mac', name: 'Mac' }],
      null,
      undefined,
      [],
      ['/home/u/workspace/api', '/home/u/workspace/web'],
      'hide',
    );
    render(WorkspaceList, { props: { store: store as never } });
    expect(screen.getByTestId('home-all-filtered')).toHaveTextContent('2 sessions hidden');
    await fireEvent.click(screen.getByRole('button', { name: /show all/i }));
    expect(store.setFolderHidden).toHaveBeenCalledWith([]);
  });
});

describe('WorkspaceList parked group', () => {
  const working = { ...ws, id: 'perch-w', name: 'busy', status: 'working' };
  const parkedA = { ...ws, id: 'perch-p1', name: 'shelved-one', status: 'parked' };
  const parkedB = { ...ws, id: 'perch-p2', name: 'shelved-two', status: 'parked' };

  it('collapses parked workspaces into one row after the rest, hidden by default', () => {
    render(WorkspaceList, { props: { store: fakeStore([ws, parkedA, parkedB, working]) as never } });
    const toggle = screen.getByRole('button', { name: /parked · 2/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('shelved-one')).toBeNull();
    expect(screen.queryByText('shelved-two')).toBeNull();
    const busy = screen.getByText('busy');
    expect(busy.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('toggles the group through the store', async () => {
    const store = fakeStore([ws, parkedA]);
    render(WorkspaceList, { props: { store: store as never } });
    await fireEvent.click(screen.getByRole('button', { name: /parked · 1/i }));
    expect(store.toggleParked).toHaveBeenCalled();
  });

  it('lists the parked workspaces once expanded, and opens one on tap', async () => {
    const store = fakeStore([ws, parkedA, parkedB]);
    store.parkedExpanded = true;
    render(WorkspaceList, { props: { store: store as never } });
    expect(screen.getByRole('button', { name: /parked · 2/i })).toHaveAttribute('aria-expanded', 'true');
    await fireEvent.click(screen.getByText('shelved-two'));
    expect(store.open).toHaveBeenCalledWith(parkedB);
  });

  it('shows no group row when nothing is parked', () => {
    render(WorkspaceList, { props: { store: fakeStore([ws, working]) as never } });
    expect(screen.queryByRole('button', { name: /parked ·/i })).toBeNull();
  });

  it('counts only the parked workspaces the project filter lets through', () => {
    const parkedWeb = { ...parkedB, projectPath: '/home/u/workspace/web' };
    const store = fakeStore(
      [ws, parkedA, parkedWeb],
      [{ id: 'mac', name: 'Mac' }],
      null,
      undefined,
      ['/home/u/workspace/api'],
    );
    render(WorkspaceList, { props: { store: store as never } });
    expect(screen.getByRole('button', { name: /parked · 1/i })).toBeInTheDocument();
  });
});

describe('WorkspaceList orchestrator nesting', () => {
  const parent = { ...ws, id: 'perch-o', name: 'orchestrator', status: 'working' };
  const childAsks = { ...ws, id: 'perch-c1', name: 'child-asks', status: 'needs-feedback', parentId: 'perch-o' };
  const childWaits = {
    ...ws, id: 'perch-c2', name: 'child-waits', status: 'working', parentId: 'perch-o', waitingOn: 'parent',
  };
  const other = { ...ws, id: 'perch-x', name: 'other', status: 'needs-feedback' };
  const list = [childAsks, other, childWaits, parent];
  // jsdom has no Web Animations API; reduced motion makes the fold's slide a no-op.
  beforeEach(() => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      addEventListener() {},
      removeEventListener() {},
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('folds children under their parent by default, the parent ranked by its most urgent child', () => {
    render(WorkspaceList, { props: { store: fakeStore(list) as never } });
    expect(screen.queryByText('child-asks')).toBeNull();
    expect(screen.queryByText('child-waits')).toBeNull();
    const names = [...document.querySelectorAll('.row .name')].map((n) => n.textContent);
    expect(names).toEqual(['orchestrator', 'other']);
    const toggle = screen.getByRole('button', { name: /show 2 child workspaces/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle.textContent).toContain('⧉ 2');
    expect(toggle.querySelector('.fold-dot')).toHaveAttribute('data-status', 'needs-feedback');
  });

  it('expands the children indented under the parent without opening it', async () => {
    const store = fakeStore(list);
    render(WorkspaceList, { props: { store: store as never } });
    await fireEvent.click(screen.getByRole('button', { name: /show 2 child workspaces/i }));
    expect(store.open).not.toHaveBeenCalled();
    const names = [...document.querySelectorAll('.row .name')].map((n) => n.textContent);
    expect(names).toEqual(['orchestrator', 'child-asks', 'child-waits', 'other']);
    expect(document.querySelectorAll('ul.children .row')).toHaveLength(2);
    const toggle = screen.getByRole('button', { name: /hide 2 child workspaces/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await fireEvent.click(toggle);
    expect(screen.queryByText('child-asks')).toBeNull();
  });

  it('keeps an orchestrator expanded across a remount of the list', async () => {
    const store = fakeStore(list);
    const first = render(WorkspaceList, { props: { store: store as never } });
    await fireEvent.click(screen.getByRole('button', { name: /show 2 child workspaces/i }));
    first.unmount();
    render(WorkspaceList, { props: { store: store as never } });
    expect(screen.getByText('child-asks')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /hide 2 child workspaces/i })).toHaveAttribute('aria-expanded', 'true');
  });

  it('labels a child waiting on its orchestrator instead of calling it working', async () => {
    render(WorkspaceList, { props: { store: fakeStore([parent, childWaits]) as never } });
    await fireEvent.click(screen.getByRole('button', { name: /show 1 child workspace/i }));
    const row = screen.getByText('child-waits').closest('.row')!;
    const badge = row.querySelector('.badge')!;
    expect(badge.textContent).toBe('Needs orchestrator');
    expect(badge).toHaveAttribute('data-status', 'working');
  });

  it('lists a child whose parent is parked at the top level', () => {
    const parkedParent = { ...parent, status: 'parked' };
    render(WorkspaceList, { props: { store: fakeStore([parkedParent, childAsks]) as never } });
    expect(screen.getByText('child-asks')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /child workspace/i })).toBeNull();
  });

  it('lists a child whose parent is on another machine at the top level', () => {
    const elsewhere = { ...childAsks, machineId: 'ubuntu' };
    render(WorkspaceList, {
      props: { store: fakeStore([parent, elsewhere], [{ id: 'mac' }, { id: 'ubuntu' }]) as never },
    });
    expect(screen.getByText('child-asks')).toBeInTheDocument();
  });
});

// `lastActivityAt` moves only when the status changes, so the row reads it as time in status.
describe('WorkspaceList status age', () => {
  beforeEach(() => vi.useFakeTimers({ now: 10 * 3_600_000 }));
  afterEach(() => vi.useRealTimers());

  it('shows how long each workspace has held its status', () => {
    render(WorkspaceList, {
      props: { store: fakeStore([{ ...ws, lastActivityAt: 7 * 3_600_000 }]) as never },
    });
    expect(screen.getByTestId('status-age')).toHaveTextContent('for 3h');
  });

  it('ticks forward on its own clock', async () => {
    render(WorkspaceList, {
      props: { store: fakeStore([{ ...ws, lastActivityAt: 10 * 3_600_000 - 30_000 }]) as never },
    });
    expect(screen.getByTestId('status-age')).toHaveTextContent('for <1m');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(screen.getByTestId('status-age')).toHaveTextContent('for 1m');
  });

  it('shows the age on parked rows too', () => {
    const store = fakeStore([{ ...ws, status: 'parked', lastActivityAt: 8 * 3_600_000 }]);
    store.parkedExpanded = true;
    render(WorkspaceList, { props: { store: store as never } });
    expect(screen.getByTestId('status-age')).toHaveTextContent('for 2h');
  });
});

describe('WorkspaceList in French', () => {
  it('renders its text in French', () => {
    setLanguage('fr');
    try {
      render(WorkspaceList, { props: { store: fakeStore([], [{ id: 'mac' }], null, 'reconnecting') as never } });
      expect(screen.getByText('Reconnexion…')).toBeTruthy();
    } finally {
      setLanguage('en');
    }
  });
});

describe('WorkspaceList project colors', () => {
  const at = (id: string, folder: string) => ({ ...ws, id, name: id, projectPath: `/home/u/workspace/${folder}` });
  const machines = [{ id: 'mac', name: 'Mac', defaultPath: '/home/u/workspace' }];
  const colored = (store: ReturnType<typeof fakeStore>) => ({
    ...store,
    projectColorOf: (w: { id: string }) => (w.id === 'a1' ? '#7fd1a8' : null),
    folderColor: (key: string) => (key === 'api' ? '#7fd1a8' : null),
  });

  it("paints a row's project name in its color, leaving the others and the rail alone", () => {
    const { container } = render(WorkspaceList, { props: { store: colored(fakeStore([at('a1', 'api'), at('w1', 'web')], machines)) as never } });
    const [api, web] = [...container.querySelectorAll('.row')] as HTMLElement[];
    expect((api!.querySelector('.path') as HTMLElement).style.color).toBe('rgb(127, 209, 168)');
    expect(api!.querySelector('.path')!.classList.contains('colored')).toBe(true);
    expect((web!.querySelector('.path') as HTMLElement).style.color).toBe('');
    expect(api!.style.borderLeftColor).toBe('');
  });

  it("paints a project header that stands for one project", () => {
    const store = { ...colored(fakeStore([at('a1', 'api'), at('w1', 'web')], machines)), groupByProject: true };
    const { container } = render(WorkspaceList, { props: { store: store as never } });
    const names = [...container.querySelectorAll('section.project .project-name')] as HTMLElement[];
    expect(names.map((n) => [n.textContent, n.style.color])).toEqual([['api', 'rgb(127, 209, 168)'], ['web', '']]);
  });
});

describe('WorkspaceList project chips', () => {
  const at = (id: string, folder: string, extra: object = {}) => ({ ...ws, id, name: id, projectPath: `/home/u/workspace/${folder}`, ...extra });
  const chips = [
    { label: 'foo/api', color: '#7fd1a8' },
    { label: 'foo/web', color: '#d6aaea' },
  ];

  it('shows a chip per project by its path in its top folder, pressed when picked, and toggles it on a tap', async () => {
    const store = { ...fakeStore([at('a1', 'foo/api'), at('w1', 'foo/web')]), projectChips: chips, pickedProjects: ['foo/web'] };
    render(WorkspaceList, { props: { store: store as never } });
    const api = screen.getByRole('button', { name: 'Show foo/api' });
    expect(api.textContent?.trim()).toBe('api');
    expect(api.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: 'Show foo/web' }).getAttribute('aria-pressed')).toBe('true');
    await fireEvent.click(api);
    expect(store.togglePickedProject).toHaveBeenCalledWith('foo/api');
  });

  it('names the top folder once, pressed when all its projects are picked, and toggles them on a tap', async () => {
    const store = { ...fakeStore([at('a1', 'foo/api'), at('w1', 'foo/web')]), projectChips: [...chips, { label: 'tool', color: '#fff' }], pickedProjects: ['foo/api'] };
    const { rerender } = render(WorkspaceList, { props: { store: store as never } });
    const folder = screen.getByRole('button', { name: 'Show all of foo' });
    expect(folder.textContent?.trim()).toBe('foo/');
    expect(folder.getAttribute('aria-pressed')).toBe('false');
    await fireEvent.click(folder);
    expect(store.togglePickedFolder).toHaveBeenCalledWith('foo');
    await rerender({ store: { ...store, pickedProjects: ['foo/api', 'foo/web'] } as never });
    expect(screen.getByRole('button', { name: 'Show all of foo' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('button', { name: 'Show all of tool' })).toBeNull();
  });

  it('leads with an All chip, pressed while nothing is picked', () => {
    const store = { ...fakeStore([at('a1', 'foo/api'), at('w1', 'foo/web')]), projectChips: chips, pickedProjects: ['bar/gone'] };
    const { container } = render(WorkspaceList, { props: { store: store as never } });
    const all = screen.getByRole('button', { name: 'Show all projects' });
    expect(all.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('.chips button')).toBe(all);
  });

  it('shows every project again from the All chip', async () => {
    const store = { ...fakeStore([at('a1', 'foo/api'), at('w1', 'foo/web')]), projectChips: chips, pickedProjects: ['foo/api', 'foo/web'] };
    render(WorkspaceList, { props: { store: store as never } });
    const all = screen.getByRole('button', { name: 'Show all projects' });
    expect(all.getAttribute('aria-pressed')).toBe('false');
    await fireEvent.click(all);
    expect(store.clearPickedProjects).toHaveBeenCalled();
  });

  it('shows no chips for a single project', () => {
    const store = { ...fakeStore([at('a1', 'foo/api')]), projectChips: chips.slice(0, 1) };
    render(WorkspaceList, { props: { store: store as never } });
    expect(screen.queryByRole('button', { name: /^Show/ })).toBeNull();
  });

  it('hides the rows the chips leave out', () => {
    const store = { ...fakeStore([at('a1', 'foo/api'), at('w1', 'foo/web')]), projectChips: chips, pickedProjects: ['foo/api'], isHiddenByChips: (w: { id: string }) => w.id === 'w1' };
    const { container } = render(WorkspaceList, { props: { store: store as never } });
    expect([...container.querySelectorAll('.row')].map((r) => r.querySelector('.name')?.textContent?.trim())).toEqual(['a1']);
  });

  it('says how many hidden workspaces need you, and shows them all on a tap', async () => {
    const store = { ...fakeStore([at('a1', 'foo/api'), at('w1', 'foo/web', { status: 'needs-feedback' })]), projectChips: chips, pickedProjects: ['foo/api'], isHiddenByChips: (w: { id: string }) => w.id === 'w1', hiddenNeedingYou: 1 };
    render(WorkspaceList, { props: { store: store as never } });
    await fireEvent.click(screen.getByRole('button', { name: '1 hidden needs you' }));
    expect(store.clearPickedProjects).toHaveBeenCalled();
  });
});

describe('WorkspaceList grouped by project', () => {
  const at = (id: string, folder: string, status: string, extra: object = {}) => ({
    ...ws, id, name: id, projectPath: `/home/u/workspace/${folder}`, status, ...extra,
  });
  const machines = [{ id: 'mac', name: 'Mac', defaultPath: '/home/u/workspace' }];
  const list = [at('a1', 'api', 'needs-feedback'), at('w1', 'web', 'review'), at('a2', 'api', 'working')];
  const climbed = at('a2', 'api', 'needs-feedback', { urgent: true });

  it('lists each project under a header, ranked by its most urgent workspace', () => {
    const store = { ...fakeStore(list, machines), groupByProject: true };
    const { container } = render(WorkspaceList, { props: { store: store as never } });
    const sections = [...container.querySelectorAll('section.project')];
    expect(sections.map((s) => s.querySelector('h2')!.textContent!.replace(/\s+/g, ' ').trim())).toEqual([
      'api 2',
      'web 1',
    ]);
    expect(screen.getByRole('group', { name: 'api, 2 workspaces' })).toBeTruthy();
    expect([...sections[0]!.querySelectorAll('.name')].map((n) => n.textContent)).toEqual(['a1', 'a2']);
  });

  it('drops the folder a row shares with its header, and keeps one that differs', () => {
    const child = at('c', 'tools', 'needs-feedback', { parentId: 'a1' });
    const store = { ...fakeStore([...list, child], machines), groupByProject: true };
    store.expandedParents.add('mac:a1');
    const { container } = render(WorkspaceList, { props: { store: store as never } });
    const paths = [...container.querySelectorAll('section.project .path')].map((p) => p.textContent);
    expect(paths).toEqual(['tools']);
  });

  it('marks the project that climbed past another, and the workspace that lifted it', async () => {
    const store = { ...fakeStore(list, machines), groupByProject: true };
    const { container, rerender } = render(WorkspaceList, { props: { store: store as never } });
    expect(container.querySelector('.rose')).toBeNull();
    const w1 = at('w1', 'web', 'needs-feedback', { urgent: true });
    await rerender({ store: { ...store, workspaces: [w1, list[0], list[2]] } as never });
    const sections = [...container.querySelectorAll('section.project')];
    expect(sections.map((s) => [s.querySelector('.project-name')!.textContent, s.classList.contains('rose')])).toEqual([
      ['web', true],
      ['api', false],
    ]);
    expect([...container.querySelectorAll('li.rose .name')].map((n) => n.textContent)).toEqual(['w1']);
  });

  it('marks only the workspace that climbed in the plain list', async () => {
    const store = fakeStore(list, machines);
    const { container, rerender } = render(WorkspaceList, { props: { store: store as never } });
    await rerender({ store: { ...store, workspaces: [climbed, list[0], list[1]] } as never });
    expect([...container.querySelectorAll('li.rose .name')].map((n) => n.textContent)).toEqual(['a2']);
  });

  it('marks nothing when a workspace sinks past the others', async () => {
    const store = { ...fakeStore(list, machines), groupByProject: true };
    const { container, rerender } = render(WorkspaceList, { props: { store: store as never } });
    const answered = at('a1', 'api', 'working');
    await rerender({ store: { ...store, workspaces: [list[1], list[2], answered] } as never });
    expect(container.querySelector('.rose')).toBeNull();
  });

  it('lets the mark fade after a moment', async () => {
    vi.useFakeTimers();
    try {
      const store = fakeStore(list, machines);
      const { container, rerender } = render(WorkspaceList, { props: { store: store as never } });
      await rerender({ store: { ...store, workspaces: [climbed, list[0], list[1]] } as never });
      expect(container.querySelector('li.rose')).not.toBeNull();
      await vi.advanceTimersByTimeAsync(2000);
      expect(container.querySelector('li.rose')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows no headers while grouping is off', () => {
    const { container } = render(WorkspaceList, { props: { store: fakeStore(list, machines) as never } });
    expect(container.querySelector('section.project')).toBeNull();
    expect(container.querySelectorAll('.path')).toHaveLength(3);
  });
});

describe('WorkspaceList long press', () => {
  const writeText = vi.fn<(text: string) => Promise<void>>();
  beforeEach(() => {
    vi.useFakeTimers();
    writeText.mockReset();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  });
  afterEach(() => vi.useRealTimers());

  const row = () => screen.getByRole('button', { name: /api/ });
  const hold = async (el: Element) => {
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(LONG_PRESS_MS);
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    await fireEvent.click(el);
  };

  it('copies the workspace id on release and does not open it', async () => {
    writeText.mockResolvedValue();
    const store = fakeStore([ws]);
    render(WorkspaceList, { props: { store: store as never } });
    await hold(row());
    expect(writeText).toHaveBeenCalledWith('perch-a');
    expect(store.open).not.toHaveBeenCalled();
    expect(await screen.findByTestId('copy-id-notice')).toHaveTextContent('Copied perch-a');
  });

  it('offers a tap to copy when the browser refuses the write', async () => {
    writeText.mockRejectedValueOnce(new DOMException('no gesture', 'NotAllowedError')).mockResolvedValue();
    render(WorkspaceList, { props: { store: fakeStore([ws]) as never } });
    await hold(row());
    await fireEvent.click(await screen.findByRole('button', { name: 'Tap to copy perch-a' }));
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(await screen.findByTestId('copy-id-notice')).toHaveTextContent('Copied perch-a');
  });
});
describe('WorkspaceList stages', () => {
  const stages = [
    { name: 'In progress', kind: 'active' as const },
    { name: 'In review', kind: 'waiting' as const },
    { name: 'Done', kind: 'done' as const },
  ];
  const at = (id: string, status: string, stage?: string, extra: object = {}) => {
    const s = stages.find((x) => x.name === stage);
    return { ...ws, id, name: id, status, stages, ...(s ? { stage: { ...s, since: 0 } } : {}), ...extra };
  };
  const list = [
    at('asks', 'needs-feedback', 'In review'),
    at('runs', 'working', 'In progress'),
    at('r1', 'needs-feedback', 'In review'),
    at('r2', 'working', 'In review', { waiting: true }),
    at('d1', 'needs-feedback', 'Done'),
  ];
  const stagedStore = (...args: Parameters<typeof fakeStore>) => ({
    ...fakeStore(...args),
    stagesView: true,
    supportsStages: () => true,
  });
  const names = (root: Element | null) => [...(root?.querySelectorAll('.name') ?? [])].map((n) => n.textContent);
  // jsdom has no Web Animations API; reduced motion makes the fold's slide a no-op.
  beforeEach(() => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      addEventListener() {},
      removeEventListener() {},
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  const headings = (root: ParentNode = document) =>
    [...root.querySelectorAll('.stage-toggle')].map((b) => b.textContent?.replace(/\s+/g, ' ').trim());

  it('heads each stage with its name and count, done first, then active stages, with no needs-you section', () => {
    const { container } = render(WorkspaceList, { props: { store: stagedStore(list) as never } });
    expect(headings()).toEqual(['Done — ready to close 1 ›', 'In progress 1 ›', 'In review 3 ›']);
    expect(screen.queryByRole('group', { name: /^Needs you/ })).toBeNull();
    expect(names(container)).toEqual(['d1', 'runs', 'asks', 'r1', 'r2']);
  });

  it('colours each heading by its stage kind', () => {
    const { container } = render(WorkspaceList, { props: { store: stagedStore(list) as never } });
    expect([...container.querySelectorAll('.stage-toggle')].map((b) => b.getAttribute('data-kind'))).toEqual([
      'done',
      'active',
      'waiting',
    ]);
  });

  it('opens every stage by default, and folds one on tap through the store', async () => {
    const store = stagedStore(list);
    const { container } = render(WorkspaceList, { props: { store: store as never } });
    const line = screen.getByRole('button', { name: 'In review · 3' });
    expect(line).toHaveAttribute('aria-expanded', 'true');
    await fireEvent.click(line);
    expect(line).toHaveAttribute('aria-expanded', 'false');
    expect(names(container)).toEqual(['d1', 'runs']);
  });

  it('names no stage on a row under its own stage heading, and Waiting for a turn that ended on a waiting stage', () => {
    const { container } = render(WorkspaceList, { props: { store: stagedStore(list) as never } });
    expect(screen.getByText('r2', { selector: '.name' }).closest('.row')!.querySelector('.badge')).toHaveTextContent('Waiting');
    expect(container.querySelector('.row .stage')).toBeNull();
  });

  it('names the stage of a child filed under another stage heading', () => {
    const parent = at('lead', 'working', 'In progress');
    const same = at('same', 'working', 'In progress', { parentId: 'lead' });
    const other = at('other', 'needs-feedback', 'In review', { parentId: 'lead' });
    const { container } = render(WorkspaceList, {
      props: { store: { ...stagedStore([other, same, parent]), expandedParents: new Set(['mac:lead']) } as never },
    });
    expect([...container.querySelectorAll('.row .stage')].map((s) => s.textContent)).toEqual(['In review']);
    expect(screen.getByText('other', { selector: '.name' }).closest('.row')!.querySelector('.stage')).not.toBeNull();
  });

  it('marks a row that climbs within its stage', async () => {
    const store = stagedStore(list);
    const { container, rerender } = render(WorkspaceList, { props: { store: store as never } });
    const asking = at('r2', 'needs-feedback', 'In review');
    await rerender({ store: { ...store, workspaces: [asking, ...list.filter((w) => w.id !== 'r2')] } as never });
    expect([...container.querySelectorAll('li.rose .name')].map((n) => n.textContent)).toEqual(['r2']);
  });

  it('files an orchestrator thread under the orchestrator stage, even with a child needing you', () => {
    const parent = at('lead', 'working', 'In review');
    const child = at('helper', 'needs-feedback', 'In progress', { parentId: 'lead' });
    const { container } = render(WorkspaceList, { props: { store: stagedStore([child, parent]) as never } });
    expect(headings()).toEqual(['In review 2 ›']);
    expect(container.querySelector('.stage-fold .fold-toggle')).not.toBeNull();
  });

  it('heads the rows with no stage only when other stages are listed', () => {
    const { unmount } = render(WorkspaceList, { props: { store: stagedStore([at('a', 'needs-feedback'), at('b', 'working')]) as never } });
    expect(headings()).toEqual([]);
    unmount();
    render(WorkspaceList, { props: { store: stagedStore([at('a', 'needs-feedback'), at('d', 'needs-feedback', 'Done')]) as never } });
    expect(headings()).toEqual(['Done — ready to close 1 ›', 'No stage 1 ›']);
  });

  it('names a legacy status by its label', () => {
    render(WorkspaceList, { props: { store: stagedStore([at('b', 'blocked'), at('f', 'finished')]) as never } });
    expect(screen.getByRole('button', { name: 'Blocked · 1' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Finished — ready to close · 1' })).toBeInTheDocument();
  });

  it('heads each project own stages under it when grouped, the done rows of all projects above them', () => {
    const machines = [{ id: 'mac', name: 'Mac', defaultPath: '/home/u/workspace' }];
    const inP = (folder: string, w: object) => ({ ...w, projectPath: `/home/u/workspace/${folder}` });
    const grouped = [inP('api', list[0]!), inP('web', list[1]!), inP('api', list[2]!), inP('web', list[4]!)];
    const store = { ...stagedStore(grouped, machines), groupByProject: true };
    const { container } = render(WorkspaceList, { props: { store: store as never } });
    const sections = [...container.querySelectorAll('section.project')].map((s) => [
      s.querySelector('.project-name')!.textContent,
      names(s),
      headings(s),
    ]);
    expect(sections).toEqual([
      ['api', ['asks', 'r1'], ['In review 2 ›']],
      ['web', ['runs'], ['In progress 1 ›']],
    ]);
    expect(headings()[0]).toBe('Done — ready to close 1 ›');
    expect(names(container)[0]).toBe('d1');
    expect(container.querySelector('section.project [aria-label^="Close "]')).toBeNull();
    expect(screen.getAllByRole('button', { name: /^Close / }).map((b) => b.getAttribute('aria-label'))).toEqual(['Close d1']);
  });

  it('puts a ✕ on each done row only, which closes it without opening it', async () => {
    const store = { ...stagedStore(list), close: vi.fn() };
    render(WorkspaceList, { props: { store: store as never } });
    const closes = screen.getAllByRole('button', { name: /^Close / });
    expect(closes.map((b) => b.getAttribute('aria-label'))).toEqual(['Close d1']);
    await fireEvent.click(closes[0]!);
    expect(store.close).toHaveBeenCalledWith(expect.objectContaining({ id: 'd1' }));
    expect(store.open).not.toHaveBeenCalled();
  });

  it('puts no ✕ outside the done section: not on a done child of an orchestrator under another stage', () => {
    const parent = at('lead', 'working', 'In progress');
    const child = at('helper', 'needs-feedback', 'Done', { parentId: 'lead' });
    const { container } = render(WorkspaceList, {
      props: { store: { ...stagedStore([child, parent]), expandedParents: new Set(['mac:lead']) } as never },
    });
    expect(names(container)).toEqual(['lead', 'helper']);
    expect(container.querySelector('.row-action')).toBeNull();
  });

  it('puts a ✕ on a done orchestrator only, not on its children under other stages', () => {
    const parent = at('lead', 'needs-feedback', 'Done');
    const child = at('helper', 'needs-feedback', 'In progress', { parentId: 'lead' });
    render(WorkspaceList, {
      props: { store: { ...stagedStore([child, parent]), expandedParents: new Set(['mac:lead']) } as never },
    });
    expect(screen.getAllByRole('button', { name: /^Close / }).map((b) => b.getAttribute('aria-label'))).toEqual(['Close lead']);
  });

  it('puts a ▶ on each review row, which moves it to In progress without opening it', async () => {
    const store = { ...stagedStore(list), setStage: vi.fn() };
    render(WorkspaceList, { props: { store: store as never } });
    const resumes = screen.getAllByRole('button', { name: /^Move / });
    expect(resumes.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Move asks to In progress',
      'Move r1 to In progress',
      'Move r2 to In progress',
    ]);
    await fireEvent.click(resumes[1]!);
    expect(store.setStage).toHaveBeenCalledWith(expect.objectContaining({ id: 'r1' }), 'In progress');
    expect(store.open).not.toHaveBeenCalled();
  });

  it('puts a ▶ on an orchestrator under review, and on its review child, each moving its own row', async () => {
    const parent = at('lead', 'needs-feedback', 'In review');
    const child = at('helper', 'needs-feedback', 'In review', { parentId: 'lead' });
    const store = { ...stagedStore([child, parent]), expandedParents: new Set(['mac:lead']), setStage: vi.fn() };
    render(WorkspaceList, { props: { store: store as never } });
    const resumes = screen.getAllByRole('button', { name: /^Move / });
    expect(resumes.map((b) => b.getAttribute('aria-label'))).toEqual(['Move lead to In progress', 'Move helper to In progress']);
    await fireEvent.click(resumes[0]!);
    expect(store.setStage).toHaveBeenCalledWith(expect.objectContaining({ id: 'lead' }), 'In progress');
    expect(store.open).not.toHaveBeenCalled();
  });

  it('puts no ▶ on a row whose agent cannot take a stage', () => {
    render(WorkspaceList, { props: { store: { ...stagedStore(list), supportsStages: () => false } as never } });
    expect(screen.queryAllByRole('button', { name: /^Move / })).toEqual([]);
  });

  it('puts a ▶ on a To do row, toward In progress, and none on an In progress row', () => {
    const withTodo = [{ name: 'To do', kind: 'active' as const }, ...stages];
    const row = (id: string, s: (typeof withTodo)[number]) => ({ ...at(id, 'needs-feedback'), stages: withTodo, stage: { ...s, since: 0 } });
    render(WorkspaceList, { props: { store: stagedStore([row('later', withTodo[0]!), row('now', withTodo[1]!)]) as never } });
    expect(screen.getAllByRole('button', { name: /^Move / }).map((b) => b.getAttribute('aria-label'))).toEqual([
      'Move later to In progress',
    ]);
  });

  it('with the setting off, lists rows as before: no needs-you heading, no stage lines, no stage label', () => {
    const { container } = render(WorkspaceList, { props: { store: fakeStore(list) as never } });
    expect(screen.queryByRole('group', { name: /^Needs you/ })).toBeNull();
    expect(container.querySelector('.stage-toggle')).toBeNull();
    expect(container.querySelector('.stage')).toBeNull();
    expect(container.querySelector('.row-action')).toBeNull();
    expect(names(container)).toEqual(['asks', 'runs', 'r1', 'r2', 'd1']);
  });

  it('with the setting off and grouped, glows only the row that lifted its project, as before', async () => {
    const machines = [{ id: 'mac', name: 'Mac', defaultPath: '/home/u/workspace' }];
    const inP = (folder: string, w: object) => ({ ...w, projectPath: `/home/u/workspace/${folder}` });
    const before = [inP('web', at('w1', 'needs-feedback')), inP('api', at('a1', 'working')), inP('api', at('a2', 'working'))];
    const store = { ...fakeStore(before, machines), groupByProject: true };
    const { container, rerender } = render(WorkspaceList, { props: { store: store as never } });
    const after = [inP('api', at('a1', 'needs-feedback')), inP('api', at('a2', 'needs-feedback')), before[0]];
    await rerender({ store: { ...store, workspaces: after } as never });
    expect([...container.querySelectorAll('li.rose .name')].map((n) => n.textContent)).toEqual(['a1']);
  });

  it('with the setting off and grouped, files every row under its project as before', () => {
    const machines = [{ id: 'mac', name: 'Mac', defaultPath: '/home/u/workspace' }];
    const inP = (folder: string, w: object) => ({ ...w, projectPath: `/home/u/workspace/${folder}` });
    const grouped = [inP('api', list[0]!), inP('web', list[1]!), inP('api', list[2]!), inP('web', list[4]!)];
    const store = { ...fakeStore(grouped, machines), groupByProject: true };
    const { container } = render(WorkspaceList, { props: { store: store as never } });
    expect(screen.queryByRole('group', { name: /^Needs you/ })).toBeNull();
    const sections = [...container.querySelectorAll('section.project')].map((s) => [s.querySelector('.project-name')!.textContent, names(s)]);
    expect(sections).toEqual([
      ['api', ['asks', 'r1']],
      ['web', ['runs', 'd1']],
    ]);
  });
});

