import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import GrantAskNotice from './GrantAskNotice.svelte';
import { setLanguage } from '../i18n.svelte';

const request = { id: 'g1', workspaceId: 'acme-3', role: 'web-dev', grant: 'prod-read', label: 'Read the production database', minutes: 30, reason: '<b>check</b> one row', askedAt: '2026-12-25T10:00:00.000Z' };
const ask = (deciding = false) => ({ machineId: 'm1', machine: 'dev', workspace: 'acme fix', request, deciding });

function fakeStore(grantAsks: unknown[] = []) {
  return { grantAsks, decideGrant: vi.fn() };
}

describe('GrantAskNotice', () => {
  it('renders nothing without a request', () => {
    render(GrantAskNotice, { props: { store: fakeStore() as never } });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it("names the workspace, machine, role, grant and minutes, and shows the box's reason as text", () => {
    render(GrantAskNotice, { props: { store: fakeStore([ask()]) as never } });
    const dialog = screen.getByRole('alertdialog', { name: 'acme fix on dev asks for access' });
    expect(dialog).toHaveTextContent('Read the production database (role web-dev) for 30 min');
    expect(screen.getByTestId('grant-reason').textContent).toBe('<b>check</b> one row');
  });

  it('approves or denies that request', async () => {
    const store = fakeStore([ask()]);
    render(GrantAskNotice, { props: { store: store as never } });
    await fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(store.decideGrant).toHaveBeenCalledWith(ask(), true);
    await fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(store.decideGrant).toHaveBeenCalledWith(ask(), false);
  });

  it('disables both buttons while the decision is on its way', () => {
    render(GrantAskNotice, { props: { store: fakeStore([ask(true)]) as never } });
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeDisabled();
  });

  it('speaks French', () => {
    setLanguage('fr');
    try {
      render(GrantAskNotice, { props: { store: fakeStore([ask()]) as never } });
      expect(screen.getByRole('alertdialog')).toHaveTextContent('acme fix sur dev demande un accès');
      expect(screen.getByRole('button', { name: 'Approuver' })).toBeInTheDocument();
    } finally {
      setLanguage('en');
    }
  });
});
