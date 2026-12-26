import { afterEach } from 'vitest';
import { userEvent } from 'vitest/browser';

export type Point = { x: number; y: number };

export function centre(el: Element): Point {
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

// Coordinates are the viewport's.
export const mouseMove = (x: number, y: number) => userEvent.pointer({ coords: { x, y } });
export const mouseDown = (x: number, y: number) => userEvent.pointer([{ coords: { x, y } }, { keys: '[MouseLeft>]' }]);
export const mouseUp = () => userEvent.pointer('[/MouseLeft]');

// Presses at `from`, moves by each offset in turn (from the press position) and releases.
export async function drag(from: Point, ...offsets: [dx: number, dy: number][]) {
  await mouseDown(from.x, from.y);
  for (const [dx, dy] of offsets) await mouseMove(from.x + dx, from.y + dy);
  await mouseUp();
}

// A test that failed mid-drag would leave the button pressed for the next one.
afterEach(() => mouseUp());
