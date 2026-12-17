import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import StatusPicker from './StatusPicker.svelte';
import { setLanguage } from '../i18n.svelte';

const names = () => screen.getAllByRole('option').map((o) => o.textContent?.trim());

describe('StatusPicker without stages', () => {
  it('shows only the activity pill, and no menu until tapped', () => {
    render(StatusPicker, { props: { status: 'needs-hands', onSelect: vi.fn() } });
    expect(screen.getByRole('button', { name: 'Activity: Needs hands' }).textContent).toBe('Needs hands');
    expect(screen.queryByRole('button', { name: /^stage:/i })).toBeNull();
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  // Only the agent's own states, and the park gesture: what the task waits on is its stage.
  it('offers the agent states and Parked in the order of the list, named as the pill names them, the current one checked', async () => {
    render(StatusPicker, { props: { status: 'parked', onSelect: vi.fn() } });
    await fireEvent.click(screen.getByRole('button', { name: 'Activity: Parked' }));
    expect(screen.getByRole('listbox', { name: 'Set activity' })).toBeTruthy();
    expect(names()).toEqual(['● Needs you', '● Working', '● Parked']);
    expect(screen.getByRole('option', { name: /parked/i })).toHaveAttribute('aria-selected', 'true');
  });

  it('checks nothing on a row an older status left Idle or Needs hands, whose pill still names it', async () => {
    render(StatusPicker, { props: { status: 'idle', onSelect: vi.fn() } });
    await fireEvent.click(screen.getByRole('button', { name: 'Activity: Idle' }));
    expect(screen.getAllByRole('option').filter((o) => o.getAttribute('aria-selected') === 'true')).toEqual([]);
  });

  it('sends each activity as its status and closes', async () => {
    const onSelect = vi.fn();
    render(StatusPicker, { props: { status: 'needs-feedback', onSelect } });
    for (const name of [/needs you/i, /working/i, /parked/i]) {
      await fireEvent.click(screen.getByRole('button', { name: /^activity:/i }));
      await fireEvent.click(screen.getByRole('option', { name }));
      expect(screen.queryByRole('listbox')).toBeNull();
    }
    expect(onSelect.mock.calls.map((c) => c[0])).toEqual(['needs-feedback', 'working', 'parked']);
  });

  it('shows a given label on the pill while the options keep naming statuses', async () => {
    render(StatusPicker, { props: { status: 'working', label: 'Needs orchestrator', onSelect: vi.fn() } });
    const pill = screen.getByRole('button', { name: 'Activity: Needs orchestrator' });
    expect(pill.textContent).toBe('Needs orchestrator');
    await fireEvent.click(pill);
    expect(screen.getByRole('option', { name: /working/i })).toHaveAttribute('aria-selected', 'true');
  });

  it('offers Waiting just above Working to an agent that takes it, sent as its own pick', async () => {
    const onSelect = vi.fn();
    render(StatusPicker, { props: { status: 'idle', canWait: true, onSelect } });
    await fireEvent.click(screen.getByRole('button', { name: 'Activity: Idle' }));
    expect(names()).toEqual(['● Needs you', '● Waiting', '● Working', '● Parked']);
    await fireEvent.click(screen.getByRole('option', { name: /waiting/i }));
    expect(onSelect).toHaveBeenCalledWith('waiting');
  });

  it('checks Working on a row that reads Waiting against an agent without the Waiting pick', async () => {
    render(StatusPicker, { props: { status: 'working', label: 'Waiting', waiting: true, onSelect: vi.fn() } });
    await fireEvent.click(screen.getByRole('button', { name: 'Activity: Waiting' }));
    expect(screen.getByRole('option', { name: /working/i })).toHaveAttribute('aria-selected', 'true');
  });

  it('colours the pill of a row that reads Waiting as Waiting, not as Working', () => {
    render(StatusPicker, { props: { status: 'working', label: 'Waiting', waiting: true, onSelect: vi.fn() } });
    expect(screen.getByRole('button', { name: 'Activity: Waiting' })).toHaveAttribute('data-status', 'waiting');
  });

  it('checks Waiting, not Working, on a row that reads Waiting', async () => {
    render(StatusPicker, { props: { status: 'working', label: 'Waiting', waiting: true, canWait: true, onSelect: vi.fn() } });
    await fireEvent.click(screen.getByRole('button', { name: 'Activity: Waiting' }));
    expect(screen.getByRole('option', { name: /waiting/i })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('option', { name: /working/i })).toHaveAttribute('aria-selected', 'false');
  });
});

describe('StatusPicker against an agent with stages', () => {
  const stages = [
    { name: 'In progress', kind: 'active' as const },
    { name: 'In review', kind: 'waiting' as const },
    { name: 'Done', kind: 'done' as const },
  ];
  const inReview = { name: 'In review', kind: 'waiting' as const, since: 1 };
  const setup = (props: Record<string, unknown> = {}) => {
    const onSelect = vi.fn();
    const onStage = vi.fn();
    render(StatusPicker, { props: { status: 'needs-feedback', stages, stage: inReview, onSelect, onStage, ...props } });
    return { onSelect, onStage };
  };

  it('shows the stage and the activity on two separate pills', () => {
    setup();
    expect(screen.getByRole('button', { name: 'Stage: In review' }).textContent).toBe('In review');
    expect(screen.getByRole('button', { name: 'Activity: Needs you' }).textContent).toBe('Needs you');
  });

  it('names the stage pill Stage when no stage is set', () => {
    setup({ stage: undefined });
    expect(screen.getByRole('button', { name: 'Stage: none' }).textContent).toBe('Stage');
  });

  // A stage the list no longer holds (a renamed default) keeps its own kind's colour.
  it('colours the stage pill by the stage kind, even for a stage the list no longer holds', () => {
    setup({ stage: { name: 'Waiting', kind: 'waiting', since: 1 } });
    expect(screen.getByRole('button', { name: 'Stage: Waiting' })).toHaveAttribute('data-kind', 'waiting');
  });

  it('opens only the project stages from the stage pill, the current one checked', async () => {
    setup();
    await fireEvent.click(screen.getByRole('button', { name: /^stage:/i }));
    expect(screen.getByRole('listbox', { name: 'Set stage' })).toBeTruthy();
    expect(names()).toEqual(['● In progress', '● In review', '● Done']);
    expect(screen.getByRole('option', { name: /in review/i })).toHaveAttribute('aria-selected', 'true');
  });

  it('keeps a single menu open at a time', async () => {
    setup();
    await fireEvent.click(screen.getByRole('button', { name: /^stage:/i }));
    await fireEvent.click(screen.getByRole('button', { name: /^activity:/i }));
    expect(screen.getAllByRole('listbox')).toHaveLength(1);
  });

  it('shows no stage pill when the agent sent no stage list', () => {
    setup({ stages: [] });
    expect(screen.queryByRole('button', { name: /^stage:/i })).toBeNull();
    expect(screen.getByRole('button', { name: /^activity:/i })).toBeTruthy();
  });

  it('sends a stage pick through onStage and closes', async () => {
    const { onStage, onSelect } = setup();
    await fireEvent.click(screen.getByRole('button', { name: /^stage:/i }));
    await fireEvent.click(screen.getByRole('option', { name: /done/i }));
    expect(onStage).toHaveBeenCalledWith('Done');
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).toBeNull();
  });
});

describe('StatusPicker in French', () => {
  it('renders its text in French', () => {
    setLanguage('fr');
    try {
      render(StatusPicker, { props: { status: 'parked', onSelect: vi.fn() } });
      expect(screen.getByRole('button', { name: 'Activité : En veille' })).toBeTruthy();
    } finally {
      setLanguage('en');
    }
  });
});
