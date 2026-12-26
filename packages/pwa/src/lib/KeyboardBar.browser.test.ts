import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import KeyboardBar from './KeyboardBar.svelte';
import { NOTCH_PX as N } from '../core/cursor-pad';
import { centre, drag, mouseMove, type Point } from './real-mouse.test-support';

// The pad captures the pointer, which only a real one allows. Everything else about the bar is in
// KeyboardBar.test.ts.
describe('KeyboardBar cursor pad', () => {
  function pad(props: { alt?: 'armed' | 'locked' } = {}): { send: ReturnType<typeof vi.fn>; at: Point } {
    const send = vi.fn();
    render(KeyboardBar, { props: { send, paste: vi.fn(), selectMode: false, onToggleSelect: vi.fn(), ...props } });
    const button = screen.getByRole('button', { name: 'Cursor pad' });
    button.scrollIntoView({ inline: 'center' });
    return { send, at: centre(button) };
  }

  it('emits nothing on a tap with no movement', async () => {
    const { send, at } = pad();
    await drag(at);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends one left arrow per notch dragged left, on past the edge of the button', async () => {
    const { send, at } = pad();
    await drag(at, [-N, 0], [-2 * N, 0], [-3 * N, 0]);
    expect(send.mock.calls).toEqual([['\x1b[D'], ['\x1b[D'], ['\x1b[D']]);
  });

  it('sends up and down arrows for a vertical drag', async () => {
    const { send, at } = pad();
    await drag(at, [0, N], [0, 0]);
    expect(send.mock.calls).toEqual([['\x1b[B'], ['\x1b[A']]);
  });

  it('ignores movement after the pointer is released', async () => {
    const { send, at } = pad();
    // Both ends on the button, a notch apart: off it, the pad would see no move at all.
    await drag({ x: at.x - N / 2 - 1, y: at.y });
    await mouseMove(at.x + N / 2 + 1, at.y);
    expect(send).not.toHaveBeenCalled();
  });

  it('consumes an armed Option on the first notch only', async () => {
    const { send, at } = pad({ alt: 'armed' });
    await drag(at, [-3 * N, 0]);
    // notch 1 = word-back chord, notches 2-3 = plain left
    expect(send.mock.calls).toEqual([['\x1bb'], ['\x1b[D'], ['\x1b[D']]);
  });

  it('keeps a locked Option applied to every notch', async () => {
    const { send, at } = pad({ alt: 'locked' });
    await drag(at, [-2 * N, 0]);
    expect(send.mock.calls).toEqual([['\x1bb'], ['\x1bb']]);
  });

  it('does not apply modifiers to vertical movement', async () => {
    const { send, at } = pad({ alt: 'locked' });
    await drag(at, [0, N]);
    expect(send.mock.calls).toEqual([['\x1b[B']]);
  });
});
