import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import App from '../App.svelte';
import { setLanguage } from '../i18n.svelte';

// Picks the layout by faking the media query's answer: jsdom's window is always 1024px, so wide.
// Tests render narrow unless they ask for wide (≥980px).
function stubWide(matches = true) {
  vi.stubGlobal('matchMedia', () => ({
    matches,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

beforeEach(() => stubWide(false));
afterEach(() => vi.unstubAllGlobals());

function fakeStore(view: string) {
  return {
    view,
    homeView: 'list',
    start: vi.fn(),
    workspaces: [],
    statuses: {},
    machines: [],
    active: null,
    recentPaths: {},
    terminalState: 'live',
    open: vi.fn(), back: vi.fn(), goCreate: vi.fn(), goSettings: vi.fn(), goNewMachine: vi.fn(),
    addMachine: vi.fn(), removeMachine: vi.fn(), requestCreate: vi.fn(),
    attach: vi.fn(), sendInput: vi.fn(), resize: vi.fn(), closeActive: vi.fn(),
    setKeyboardAnchor: vi.fn(), reconnectAll: vi.fn(), syncAddresses: vi.fn(), callVisible: vi.fn(), logConnectivity: vi.fn(),
    refreshMachines: vi.fn(), openPairingLink: vi.fn((href: string) => href.includes('#pair?')),
    openWorkspaceLink: vi.fn((href: string) => href.includes('#open?')), requestWorkspaceOpen: vi.fn(),
    unattachedBrowserSessions: () => [] as { connectionId: string; name: string }[],
    openBrowserView: vi.fn(),
    browserTarget: null as { connectionId: string; session: string } | null,
    closeBrowserView: vi.fn(),
    openBrowserStream: vi.fn(() => null),
    folderFilter: [] as string[],
    projectChips: [],
    pickedProjects: [],
    togglePickedProject: vi.fn(),
    togglePickedFolder: vi.fn(),
    clearPickedProjects: vi.fn(),
    isHiddenByChips: () => false,
    hiddenNeedingYou: 0,
    folderHidden: [] as string[],
    folderFilterMode: 'only' as const,
    setFolderFilter: vi.fn(), setFolderHidden: vi.fn(), setFolderFilterMode: vi.fn(),
    deviceNotices: [],
    grantAsks: [],
    ended: {},
    dismissDeviceNotice: vi.fn(),
    dictationKeySources: () => [] as string[],
    readAloudVoice: { source: 'device', voice: null },
    elevenLabsCatalogMachine: null,
  };
}

describe('App', () => {
  it('calls start on mount and renders the list view', () => {
    const store = fakeStore('list');
    render(App, { props: { store: store as never } });
    expect(store.start).toHaveBeenCalled();
    expect(screen.getByText('Tarfa')).toBeInTheDocument();
  });

  it('renders the settings view', () => {
    const store = fakeStore('settings');
    render(App, { props: { store: store as never } });
    expect(screen.getByText(/machines/i)).toBeInTheDocument();
  });

  it('narrow layout shows only the active view, no sidebar', () => {
    const store = fakeStore('settings');
    render(App, { props: { store: store as never } });
    expect(screen.getByText(/machines/i)).toBeInTheDocument();
    expect(screen.queryByText('Tarfa')).not.toBeInTheDocument();
  });

  it('wide layout shows the workspace sidebar beside the active view', () => {
    stubWide();
    const store = fakeStore('settings');
    render(App, { props: { store: store as never } });
    // Sidebar (workspace list header) and the right-pane active view render together.
    expect(screen.getByText('Tarfa')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument();
  });

  it('wide layout shows a placeholder in the right pane when no workspace is selected', () => {
    stubWide();
    const store = fakeStore('list');
    render(App, { props: { store: store as never } });
    expect(screen.getByText('Tarfa')).toBeInTheDocument();
    expect(screen.getByText(/select a workspace/i)).toBeInTheDocument();
  });

  it('renders the file viewer, whose code loads on demand', async () => {
    const store = fakeStore('viewer');
    Object.assign(store, { fileView: { path: '/p/notes.md', text: '# Loaded later', binary: false, mediaType: 'text/markdown' } });
    render(App, { props: { store: store as never } });
    expect(await screen.findByRole('heading', { name: 'Loaded later' })).toBeInTheDocument();
  });

  it('renders the browser view for an open browser target', () => {
    const store = fakeStore('browserView');
    store.browserTarget = { connectionId: 'mac', session: 'github' };
    render(App, { props: { store: store as never } });
    expect(store.openBrowserStream).toHaveBeenCalled();
    expect(screen.getByText('github')).toBeInTheDocument();
  });

  it('reconnects machines when the tab returns to the foreground', () => {
    const store = fakeStore('list');
    render(App, { props: { store: store as never } });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(store.reconnectAll).toHaveBeenCalled();
    expect(store.syncAddresses).toHaveBeenCalledWith('visible');
    expect(store.callVisible).toHaveBeenCalled();
  });

  it('re-reads the machine entries when another page context of the app changes them, or on return', () => {
    const store = fakeStore('list');
    render(App, { props: { store: store as never } });
    window.dispatchEvent(new StorageEvent('storage', { key: 'tarfa.machines' }));
    expect(store.refreshMachines).toHaveBeenCalledTimes(1);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(store.refreshMachines).toHaveBeenCalledTimes(2);
  });

  it('pairs from a pairing link and opens a workspace link tapped anywhere in the app, instead of following either', () => {
    const store = fakeStore('list');
    render(App, { props: { store: store as never } });
    const pairing = Object.assign(document.createElement('a'), { href: 'https://pwa.example/#pair?u=x' });
    const plain = Object.assign(document.createElement('a'), { href: 'https://example.com/' });
    const workspace = Object.assign(document.createElement('a'), { href: 'https://pwa.example/#open?k=x&w=y' });
    document.body.append(pairing, plain, workspace);
    const followed = (a: HTMLAnchorElement) => a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(followed(pairing)).toBe(false);
    expect(followed(plain)).toBe(true);
    expect(followed(workspace)).toBe(false);
    expect(store.openPairingLink).toHaveBeenCalledWith('https://pwa.example/#pair?u=x');
    expect(store.openWorkspaceLink).toHaveBeenCalledWith('https://pwa.example/#open?k=x&w=y');
    pairing.remove();
    plain.remove();
    workspace.remove();
  });

  it('reconnects machines when the browser comes back online', () => {
    const store = fakeStore('list');
    render(App, { props: { store: store as never } });
    window.dispatchEvent(new Event('online'));
    expect(store.reconnectAll).toHaveBeenCalled();
    expect(store.syncAddresses).toHaveBeenCalledWith('network');
  });

  it('removes the reconnect listeners on unmount', () => {
    const store = fakeStore('list');
    const { unmount } = render(App, { props: { store: store as never } });
    unmount();
    window.dispatchEvent(new Event('online'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(store.reconnectAll).not.toHaveBeenCalled();
  });
});

describe('App in French', () => {
  it('renders its text in French', () => {
    setLanguage('fr');
    try {
      stubWide();
      render(App, { props: { store: fakeStore('list') as never } });
      expect(screen.getByText('Choisissez un espace de travail')).toBeInTheDocument();
    } finally {
      setLanguage('en');
    }
  });
});
