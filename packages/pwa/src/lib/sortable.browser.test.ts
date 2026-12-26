import { describe, it, expect, vi, afterEach } from 'vitest';
import { sortable } from './sortable';
import { centre, drag, mouseDown, mouseMove, mouseUp } from './real-mouse.test-support';

function list(count: number) {
  const ul = document.createElement('ul');
  ul.style.cssText = 'margin: 0; padding: 0; width: 200px; list-style: none';
  for (let i = 0; i < count; i++) {
    const li = document.createElement('li');
    li.setAttribute('data-sort-row', '');
    li.style.height = '50px';
    const handle = document.createElement('button');
    handle.setAttribute('data-sort-handle', '');
    li.append(handle);
    ul.append(li);
  }
  const extra = document.createElement('li');
  extra.textContent = 'Add';
  ul.append(extra);
  document.body.append(ul);
  const onMove = vi.fn();
  const action = sortable(ul, { onMove });
  destroy = action.destroy;
  const handles = [...ul.querySelectorAll<HTMLElement>('[data-sort-handle]')];
  return { ul, onMove, action, handles };
}

let destroy: (() => void) | null = null;
afterEach(() => {
  destroy?.();
  document.body.innerHTML = '';
});

describe('sortable', () => {
  it('moves the dragged row to where it is dropped, once', async () => {
    const { onMove, handles } = list(3);
    const from = centre(handles[0]!);
    await mouseDown(from.x, from.y);
    await mouseMove(from.x, from.y + 30);
    await mouseMove(from.x, from.y + 80);
    expect(onMove).not.toHaveBeenCalled();
    await mouseUp();
    expect(onMove).toHaveBeenCalledOnce();
    expect(onMove).toHaveBeenCalledWith(0, 2);
  });

  it('slides the rows it passes while dragging, and clears them on drop', async () => {
    const { ul, handles } = list(3);
    const rows = [...ul.querySelectorAll<HTMLElement>('[data-sort-row]')];
    const from = centre(handles[2]!);
    await mouseDown(from.x, from.y);
    await mouseMove(from.x, from.y - 30);
    expect(rows[2]!.style.transform).toBe('translateY(-30px)');
    expect(rows[1]!.style.transform).toBe('translateY(50px)');
    expect(rows[0]!.style.transform).toBe('');
    await mouseUp();
    expect(rows.map((r) => r.style.transform)).toEqual(['', '', '']);
  });

  it('keeps following a pointer that strays off the list', async () => {
    const { ul, onMove, handles } = list(3);
    const outside = ul.getBoundingClientRect().right + 50;
    const from = centre(handles[0]!);
    await drag(from, [outside - from.x, 30], [outside - from.x, 80]);
    expect(onMove).toHaveBeenCalledWith(0, 2);
  });

  it('does nothing when dropped where it started', async () => {
    const { onMove, handles } = list(3);
    await drag(centre(handles[1]!), [0, 10]);
    expect(onMove).not.toHaveBeenCalled();
  });

  // No mouse makes a browser cancel a drag, so the event itself is synthetic.
  it('does nothing when the browser cancels the drag', async () => {
    const { ul, onMove, handles } = list(3);
    let pointerId = -1;
    ul.addEventListener('pointerdown', (e) => (pointerId = e.pointerId));
    const from = centre(handles[0]!);
    await mouseDown(from.x, from.y);
    await mouseMove(from.x, from.y + 80);
    handles[0]!.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId }));
    await mouseUp();
    expect(onMove).not.toHaveBeenCalled();
  });

  it('cancels when the dragged row leaves the page, and can drag again', async () => {
    const { ul, onMove, handles } = list(3);
    const other = ul.querySelector<HTMLElement>('[data-sort-row]:nth-child(2)')!;
    const from = centre(handles[0]!);
    await mouseDown(from.x, from.y);
    await mouseMove(from.x, from.y + 80);
    expect(other.style.transform).not.toBe('');
    handles[0]!.closest('li')!.remove();
    await mouseMove(ul.getBoundingClientRect().right + 50, from.y + 80);
    expect(other.style.transform).toBe('');
    await mouseUp();
    expect(onMove).not.toHaveBeenCalled();
    await drag(centre(handles[1]!), [0, 60]);
    expect(onMove).toHaveBeenCalledWith(0, 1);
  });

  // A list re-rendered under the finger (an entry added in another window) would make the
  // indexes name other rows.
  it('drops nothing when the list changed during the drag', async () => {
    const { ul, onMove, handles } = list(3);
    const from = centre(handles[0]!);
    await mouseDown(from.x, from.y);
    await mouseMove(from.x, from.y + 80);
    ul.querySelector('[data-sort-row]:nth-child(2)')!.remove();
    await mouseUp();
    expect(onMove).not.toHaveBeenCalled();
  });

  it('ignores a press outside a handle', async () => {
    const { ul, onMove } = list(2);
    const row = ul.querySelector('[data-sort-row]')!;
    await drag(centre(row), [0, 60]);
    expect(onMove).not.toHaveBeenCalled();
  });

  it('moves a row by one with the arrow keys, never past either end', () => {
    const { onMove, handles } = list(3);
    const key = (target: Element, k: string) => target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
    key(handles[0]!, 'ArrowDown');
    expect(onMove).toHaveBeenLastCalledWith(0, 1);
    key(handles[2]!, 'ArrowUp');
    expect(onMove).toHaveBeenLastCalledWith(2, 1);
    onMove.mockClear();
    key(handles[0]!, 'ArrowUp');
    key(handles[2]!, 'ArrowDown');
    expect(onMove).not.toHaveBeenCalled();
  });
});
