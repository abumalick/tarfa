import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import StatusPicker from './StatusPicker.svelte';
import { setLanguage } from '../i18n.svelte';

describe('StatusPicker', () => {
  it('shows the current status label and no menu until tapped', () => {
    render(StatusPicker, { props: { status: 'blocked', onSelect: vi.fn() } });
    expect(screen.getByRole('button', { name: /status: blocked/i })).toBeTruthy();
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('opens a listbox of all 8 statuses in canonical order', async () => {
    render(StatusPicker, { props: { status: 'idle', onSelect: vi.fn() } });
    await fireEvent.click(screen.getByRole('button', { name: /status: idle/i }));
    const options = screen.getAllByRole('option').map((o) => o.textContent?.trim());
    expect(options).toEqual([
      '● Needs you',
      '● Needs hands',
      '● Idle',
      '● Finished',
      '● Parked',
      '● Blocked',
      '● Review',
      '● Working',
    ]);
  });

  it('calls onSelect with the chosen status and closes the menu', async () => {
    const onSelect = vi.fn();
    render(StatusPicker, { props: { status: 'idle', onSelect } });
    await fireEvent.click(screen.getByRole('button', { name: /status: idle/i }));
    await fireEvent.click(screen.getByRole('option', { name: /parked/i }));
    expect(onSelect).toHaveBeenCalledWith('parked');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('shows a given label on the pill while the options keep naming statuses', async () => {
    render(StatusPicker, { props: { status: 'working', label: 'Needs orchestrator', onSelect: vi.fn() } });
    const pill = screen.getByRole('button', { name: /status: needs orchestrator/i });
    expect(pill.textContent).toBe('Needs orchestrator');
    await fireEvent.click(pill);
    expect(screen.getByRole('option', { name: /working/i })).toHaveAttribute('aria-selected', 'true');
  });
});

describe('StatusPicker against an agent with stages', () => {
  const stages = [
    { name: 'In progress', kind: 'active' as const },
    { name: 'In review', kind: 'waiting' as const },
    { name: 'Done', kind: 'done' as const },
  ];
  const setup = (props: Record<string, unknown> = {}) => {
    const onSelect = vi.fn();
    const onStage = vi.fn();
    render(StatusPicker, { props: { status: 'needs-feedback', stages, stage: 'In review', onSelect, onStage, ...props } });
    return { onSelect, onStage };
  };
  const names = () => screen.getAllByRole('option').map((o) => o.textContent?.trim());

  it('shows the stage and the activity on two separate pills', () => {
    setup();
    expect(screen.getByRole('button', { name: 'Stage: In review' }).textContent).toBe('In review');
    expect(screen.getByRole('button', { name: 'Activity: Needs you' }).textContent).toBe('Needs you');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('names the stage pill Stage when no stage is set', () => {
    setup({ stage: undefined });
    expect(screen.getByRole('button', { name: 'Stage: none' }).textContent).toBe('Stage');
  });

  it('opens only the project stages from the stage pill, the current one checked', async () => {
    setup();
    await fireEvent.click(screen.getByRole('button', { name: /^stage:/i }));
    expect(screen.getByRole('listbox', { name: 'Set stage' })).toBeTruthy();
    expect(names()).toEqual(['● In progress', '● In review', '● Done']);
    expect(screen.getByRole('option', { name: /in review/i })).toHaveAttribute('aria-selected', 'true');
  });

  it('opens the activities from the activity pill, the current one checked', async () => {
    setup();
    await fireEvent.click(screen.getByRole('button', { name: /^activity:/i }));
    expect(screen.getByRole('listbox', { name: 'Set activity' })).toBeTruthy();
    expect(names()).toEqual(['● Needs you', '● Working', '● Seen', '● Needs hands', '● Park']);
    expect(screen.getByRole('option', { name: /needs you/i })).toHaveAttribute('aria-selected', 'true');
  });

  it('opening one menu closes the other', async () => {
    setup();
    await fireEvent.click(screen.getByRole('button', { name: /^stage:/i }));
    await fireEvent.click(screen.getByRole('button', { name: /^activity:/i }));
    expect(screen.getAllByRole('listbox')).toHaveLength(1);
    expect(screen.getByRole('listbox', { name: 'Set activity' })).toBeTruthy();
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

  it('sends each activity as its status', async () => {
    const { onSelect } = setup();
    const pick = async (name: RegExp) => {
      await fireEvent.click(screen.getByRole('button', { name: /^activity:/i }));
      await fireEvent.click(screen.getByRole('option', { name }));
    };
    await pick(/needs you/i);
    await pick(/working/i);
    await pick(/seen/i);
    await pick(/needs hands/i);
    await pick(/park/i);
    expect(onSelect.mock.calls.map((c) => c[0])).toEqual(['needs-feedback', 'working', 'idle', 'needs-hands', 'parked']);
  });

  it('shows a given label on the activity pill', () => {
    setup({ status: 'working', label: 'Waiting' });
    expect(screen.getByRole('button', { name: 'Activity: Waiting' })).toBeTruthy();
  });
});

describe('StatusPicker in French', () => {
  it('renders its text in French', () => {
    setLanguage('fr');
    try {
      render(StatusPicker, { props: { status: 'parked', onSelect: vi.fn() } });
      expect(screen.getByRole('button', { name: 'Statut : En veille' })).toBeTruthy();
    } finally {
      setLanguage('en');
    }
  });
});
