import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/svelte';
import GrantHistory from './GrantHistory.svelte';
import { setLanguage } from '../i18n.svelte';

const request = { id: 'g1', workspaceId: 'acme-3', role: 'web-dev', grant: 'prod-read', label: 'Read prod', minutes: 30, reason: 'check <one> row', askedAt: '2026-12-25T10:00:00.000Z' };

describe('GrantHistory', () => {
  it('says it is loading until the entries come, and when there are none', async () => {
    const { rerender } = render(GrantHistory, { props: { entries: null, onClose: vi.fn() } });
    expect(screen.getByRole('dialog', { name: 'Grant history' })).toHaveTextContent('Loading…');
    await rerender({ entries: [], onClose: vi.fn() });
    expect(screen.getByRole('dialog')).toHaveTextContent('This workspace has asked for no grant yet.');
  });

  it('lists each request with its reason and outcome, and each run with its input and exit code', () => {
    render(GrantHistory, {
      props: {
        entries: [
          { kind: 'request', ...request, outcome: 'approved', decidedAt: '2026-12-25T10:01:00.000Z', until: '2026-12-25T10:31:00.000Z' },
          { kind: 'run', at: '2026-12-25T10:02:00.000Z', grant: 'prod-read', command: ['sql'], stdin: 'select 1', code: 0 },
          { kind: 'run', at: '2026-12-25T10:03:00.000Z', grant: 'prod-read', command: ['tables'] },
          { kind: 'request', ...request, id: 'g2', outcome: 'denied' },
          { kind: 'request', ...request, id: 'g3', outcome: 'waiting' },
        ],
        onClose: vi.fn(),
      },
    });
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(5);
    expect(items[0]).toHaveTextContent('Asked: Read prod, 30 min');
    expect(within(items[0]!).getByTestId('history-reason').textContent).toBe('check <one> row');
    expect(items[0]?.textContent).toMatch(/Approved, until .+ \(decided .+\)/);
    expect(items[1]).toHaveTextContent('Ran prod-read sql');
    expect(items[1]).toHaveTextContent('exit 0');
    expect(items[1]).toHaveTextContent('select 1');
    expect(items[2]).toHaveTextContent('no end recorded');
    expect(items[3]).toHaveTextContent('Denied');
    expect(items[4]).toHaveTextContent('Waiting for your decision');
  });

  it('closes', async () => {
    const onClose = vi.fn();
    render(GrantHistory, { props: { entries: [], onClose } });
    await fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('speaks French', () => {
    setLanguage('fr');
    try {
      render(GrantHistory, { props: { entries: [{ kind: 'request', ...request, outcome: 'dropped' }], onClose: vi.fn() } });
      expect(screen.getByRole('dialog', { name: 'Historique des accès' })).toHaveTextContent('Abandonné');
    } finally {
      setLanguage('en');
    }
  });
});
