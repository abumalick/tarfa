import { commands } from '@vitest/browser/context';

export type Point = { x: number; y: number };

export function centre(el: Element): Point {
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

export const mouseMove = (x: number, y: number) => commands.mouse([{ type: 'move', x, y }]);
export const mouseDown = (x: number, y: number) => commands.mouse([{ type: 'move', x, y }, { type: 'down' }]);
export const mouseUp = () => commands.mouse([{ type: 'up' }]);
export const mouseWheel = (deltaY: number) => commands.mouse([{ type: 'wheel', deltaY }]);

// Presses at `from`, moves by each offset in turn (from the press position) and releases.
export async function drag(from: Point, ...offsets: [dx: number, dy: number][]) {
  await mouseDown(from.x, from.y);
  for (const [dx, dy] of offsets) await mouseMove(from.x + dx, from.y + dy);
  await mouseUp();
}
