import { describe, it, expect, vi, afterEach } from 'vitest';
import { render } from '@testing-library/svelte';
import { userEvent } from '@vitest/browser/context';
import ImageViewer from './ImageViewer.svelte';
import { centre, drag, mouseMove, mouseWheel } from './real-mouse.test-support';

// The gestures need a loaded image and a frame with a size. Everything else about the viewer is in
// ImageViewer.test.ts.
describe('ImageViewer gestures', () => {
  let url = '';
  afterEach(() => {
    vi.restoreAllMocks();
    URL.revokeObjectURL(url);
  });

  async function open() {
    const source = Object.assign(document.createElement('canvas'), { width: 800, height: 400 });
    const blob = await new Promise<Blob>((resolve) => source.toBlob((b) => resolve(b!)));
    url = URL.createObjectURL(blob);
    const store = {
      fileView: { path: '/p/logo.png', text: '', mediaType: 'image/png', blobUrl: url, truncated: false, binary: false },
      viewError: null,
      closeViewer: vi.fn(),
      showImageNeighbor: vi.fn(),
    };
    const { container } = render(ImageViewer, { props: { store: store as never } });
    const frame = container.querySelector<HTMLElement>('.frame')!;
    const img = frame.querySelector('img')!;
    await vi.waitFor(() => expect(img.getBoundingClientRect().width).toBeCloseTo(frame.clientWidth, 0));
    // The viewer takes a press in the page's first 300 ms for the second half of a double tap.
    await vi.waitFor(() => expect(performance.now()).toBeGreaterThan(300));
    return { store, frame, img, width: () => img.getBoundingClientRect().width };
  }

  async function zoomIn(frame: HTMLElement) {
    const { x, y } = centre(frame);
    await mouseMove(x, y);
    await userEvent.keyboard('{Control>}');
    await mouseWheel(-200);
    await userEvent.keyboard('{/Control}');
  }

  it('opens fitted to the width of the frame, centred', async () => {
    const { frame, img } = await open();
    expect(centre(img).x).toBeCloseTo(centre(frame).x, 0);
    expect(centre(img).y).toBeCloseTo(centre(frame).y, 0);
  });

  it('zooms on Ctrl+wheel, and a drag then pans instead of changing image', async () => {
    const { store, frame, img, width } = await open();
    const fitted = width();
    await zoomIn(frame);
    await vi.waitFor(() => expect(width()).toBeGreaterThan(fitted * 1.2));
    const left = img.getBoundingClientRect().left;
    // Far enough for a swipe at the fitted size.
    await drag(centre(frame), [50, 0], [100, 0]);
    expect(img.getBoundingClientRect().left).toBeCloseTo(left + 100, 0);
    expect(store.showImageNeighbor).not.toHaveBeenCalled();
  });

  it('goes back to the fitted size on a double tap', async () => {
    const { frame, width } = await open();
    const fitted = width();
    await zoomIn(frame);
    await vi.waitFor(() => expect(width()).toBeGreaterThan(fitted * 1.2));
    await userEvent.dblClick(frame);
    await vi.waitFor(() => expect(width()).toBeCloseTo(fitted, 0));
  });

  it('asks for the next image on a swipe at the fitted size', async () => {
    const { store, frame } = await open();
    // Too short for a swipe until it leaves the frame, which only a captured pointer follows.
    const at = centre(frame);
    await drag(at, [-30, 0], [frame.getBoundingClientRect().left - 4 - at.x, 0]);
    expect(store.showImageNeighbor).toHaveBeenCalledExactlyOnceWith(1);
  });

  // Playwright drives a single pointer, so the two fingers are synthetic, and capture, which a
  // synthetic pointer cannot take, is stubbed.
  it('zooms with two fingers, and does not take the pinch for a swipe', async () => {
    const { store, frame, width } = await open();
    const fitted = width();
    vi.spyOn(frame, 'setPointerCapture').mockImplementation(() => undefined);
    const { x, y } = centre(frame);
    const finger = (type: string, pointerId: number, dx: number) =>
      frame.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId, clientX: x + dx, clientY: y }));
    // The first finger travels far enough for a swipe before the second lands.
    finger('pointerdown', 1, 40);
    finger('pointermove', 1, -40);
    finger('pointerdown', 2, 40);
    finger('pointermove', 1, -80);
    finger('pointermove', 2, 80);
    await vi.waitFor(() => expect(width()).toBeCloseTo(fitted * 2, 0));
    finger('pointerup', 1, -80);
    finger('pointerup', 2, 80);
    expect(store.showImageNeighbor).not.toHaveBeenCalled();
  });
});
