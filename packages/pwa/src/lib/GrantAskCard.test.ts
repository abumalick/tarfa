import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import GrantAskCard from './GrantAskCard.svelte';
import { setLanguage } from '../i18n.svelte';

const request = { id: 'g1', workspaceId: 'acme-3', role: 'web-dev', grant: 'prod-read', label: 'Read the production database', minutes: 30, reason: '<b>check</b> one row', askedAt: '2026-12-25T10:00:00.000Z' };
const ask = (deciding = false) => ({ machineId: 'm1', machine: 'dev', workspace: 'acme fix', request, deciding });

function setup(deciding = false) {
  const onDecide = vi.fn();
  const onHistory = vi.fn();
  render(GrantAskCard, { props: { ask: ask(deciding), onDecide, onHistory } });
  return { onDecide, onHistory };
}

describe('GrantAskCard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("names the role, grant and minutes, and shows the box's reason as text", () => {
    setup();
    const card = screen.getByRole('group', { name: 'This box asks for access' });
    expect(card).toHaveTextContent('Read the production database (role web-dev) for 30 min');
    expect(card).toHaveTextContent(`Asked ${new Date(request.askedAt).toLocaleString('en', { dateStyle: 'short', timeStyle: 'short' })}`);
    expect(screen.getByTestId('grant-reason').textContent).toBe('<b>check</b> one row');
  });

  it('approves only once armed, denies at once, and opens the history', async () => {
    const { onDecide, onHistory } = setup();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    await fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(onDecide).toHaveBeenCalledWith(false);
    await vi.advanceTimersByTimeAsync(600);
    await fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(onDecide).toHaveBeenCalledWith(true);
    await fireEvent.click(screen.getByRole('button', { name: 'History' }));
    expect(onHistory).toHaveBeenCalled();
  });

  it('folds to one line so the terminal stays readable, and unfolds', async () => {
    setup();
    await fireEvent.click(screen.getByRole('button', { name: 'Hide' }));
    expect(screen.queryByTestId('grant-reason')).not.toBeInTheDocument();
    expect(screen.getByRole('group')).toHaveTextContent('This box waits for your decision on access');
    await fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    expect(screen.getByTestId('grant-reason')).toBeInTheDocument();
  });

  it('stays armed when the store hands it a new object for the same request', async () => {
    const onDecide = vi.fn();
    const { rerender } = render(GrantAskCard, { props: { ask: ask(), onDecide, onHistory: vi.fn() } });
    await vi.advanceTimersByTimeAsync(600);
    await rerender({ ask: ask(), onDecide, onHistory: vi.fn() });
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
    await rerender({ ask: { ...ask(), request: { ...request, id: 'g2' } }, onDecide, onHistory: vi.fn() });
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
  });

  it('disables both decisions while one is on its way', async () => {
    setup(true);
    await vi.advanceTimersByTimeAsync(600);
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeDisabled();
  });

  it('speaks French', () => {
    setLanguage('fr');
    try {
      setup();
      expect(screen.getByRole('group')).toHaveTextContent('Cette box demande un accès');
      expect(screen.getByRole('button', { name: 'Approuver' })).toBeInTheDocument();
    } finally {
      setLanguage('en');
    }
  });
});
