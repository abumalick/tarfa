import { describe, it, expect, vi, afterEach } from 'vitest';
import { setLanguage } from '../i18n.svelte';
import { render, screen, fireEvent } from '@testing-library/svelte';
import { tick } from 'svelte';
import type { BrowserClientMessage, BrowserEndedReason } from '@tarfa/contracts';
import BrowserView from './BrowserView.svelte';
import { centre, drag, mouseDown, mouseUp } from './real-mouse.test-support';

type Handlers = {
  onFrame: (data: string, meta: { deviceWidth: number; deviceHeight: number }) => void;
  onUrl: (url: string) => void;
  onState: (state: 'connecting' | 'online' | 'ended') => void;
  endedReason?: (reason: BrowserEndedReason) => void;
};

// One real JPEG, in a colour the canvas never has by itself.
function jpegFrame(width: number, height: number): string {
  const source = Object.assign(document.createElement('canvas'), { width, height });
  const ctx = source.getContext('2d')!;
  ctx.fillStyle = 'rgb(255, 0, 0)';
  ctx.fillRect(0, 0, width, height);
  return source.toDataURL('image/jpeg').split(',')[1]!;
}

function setup(session = 'perch-a') {
  const sent: BrowserClientMessage[] = [];
  const stream = {
    open: vi.fn(),
    close: vi.fn(),
    send: vi.fn((m: BrowserClientMessage) => sent.push(m)),
  };
  let handlers: Handlers | null = null;
  const store = {
    browserTarget: { connectionId: 'mac', session },
    closeBrowserView: vi.fn(),
    browserSessionClosed: vi.fn(),
    openBrowserStream: vi.fn((cbs: Handlers) => {
      handlers = cbs;
      return stream;
    }),
  };
  const utils = render(BrowserView, { props: { store: store as never } });
  return { ...utils, store, stream, sent, handlers: () => handlers! };
}

// Mouse positions land on whole CSS pixels, a small fraction of a device pixel here.
const near = (n: number) => expect.closeTo(n, 1);

const canvasOf = (h: ReturnType<typeof setup>) => h.container.querySelector('canvas')!;

function redAt(canvas: HTMLCanvasElement, x: number, y: number): boolean {
  const [r, g, , a] = canvas.getContext('2d')!.getImageData(x, y, 1, 1).data;
  return a === 255 && r! > 200 && g! < 50;
}

async function goOnline(h: ReturnType<typeof setup>, deviceW = 8, deviceH = 8) {
  h.handlers().onState('online');
  h.handlers().onFrame(jpegFrame(deviceW, deviceH), { deviceWidth: deviceW, deviceHeight: deviceH });
  const canvas = canvasOf(h);
  await vi.waitFor(() => expect(redAt(canvas, canvas.width >> 1, canvas.height >> 1)).toBe(true));
}

describe('BrowserView', () => {
  it('opens the stream on mount and closes it on unmount', () => {
    const h = setup();
    expect(h.store.openBrowserStream).toHaveBeenCalled();
    expect(h.stream.open).toHaveBeenCalledTimes(1);
    h.unmount();
    expect(h.stream.close).toHaveBeenCalled();
  });

  it('shows a connecting state before the stream is online', () => {
    setup();
    expect(screen.getByText(/connecting/i)).toBeInTheDocument();
  });

  it('draws a received frame letterboxed on the canvas', async () => {
    const h = setup();
    const canvas = canvasOf(h);
    const box = canvas.getBoundingClientRect();
    await goOnline(h, 80, 20);
    expect([canvas.width, canvas.height]).toEqual([Math.round(box.width), Math.round(box.height)]);
    // As wide as the canvas, a quarter as high, centred between two empty bars.
    const midY = canvas.height >> 1;
    const half = canvas.width / 8;
    expect(redAt(canvas, 2, midY)).toBe(true);
    expect(redAt(canvas, canvas.width - 3, midY)).toBe(true);
    expect(redAt(canvas, canvas.width >> 1, Math.ceil(midY - half) + 2)).toBe(true);
    expect(redAt(canvas, canvas.width >> 1, Math.floor(midY - half) - 2)).toBe(false);
    expect(redAt(canvas, canvas.width >> 1, Math.ceil(midY + half) + 2)).toBe(false);
  });

  it('shows the streamed url and submits an edited one as navigate', async () => {
    const h = setup();
    h.handlers().onState('online');
    h.handlers().onUrl('https://old.example');
    await tick();
    const input = screen.getByRole('textbox', { name: /url/i }) as HTMLInputElement;
    expect(input.value).toBe('https://old.example');
    await fireEvent.input(input, { target: { value: 'https://example.com' } });
    await fireEvent.submit(input.closest('form')!);
    expect(h.sent).toContainEqual({ type: 'navigate', url: 'https://example.com' });
  });

  it('prefixes https:// when the submitted url has no scheme', async () => {
    const h = setup();
    h.handlers().onState('online');
    await tick();
    const input = screen.getByRole('textbox', { name: /url/i });
    await fireEvent.input(input, { target: { value: 'example.com' } });
    await fireEvent.submit(input.closest('form')!);
    expect(h.sent).toContainEqual({ type: 'navigate', url: 'https://example.com' });
  });

  it('sends a mousePressed/mouseReleased pair for a tap, scaled to device pixels', async () => {
    const h = setup();
    await goOnline(h);
    await drag(centre(canvasOf(h)));
    expect(h.sent).toContainEqual({ type: 'input_mouse', eventType: 'mousePressed', x: near(4), y: near(4), button: 'left', clickCount: 1 });
    expect(h.sent).toContainEqual({ type: 'input_mouse', eventType: 'mouseReleased', x: near(4), y: near(4), button: 'left', clickCount: 1 });
  });

  it('clicks at the pointer-DOWN position when the finger rolls within the threshold', async () => {
    const h = setup();
    await goOnline(h);
    await drag(centre(canvasOf(h)), [6, 6]);
    // The press position is the user's intent; a release shifted by finger roll is not.
    expect(h.sent).toContainEqual(
      expect.objectContaining({ type: 'input_mouse', eventType: 'mousePressed', x: near(4), y: near(4) }),
    );
  });

  // No mouse makes a browser cancel a gesture, so the event itself is synthetic.
  it('sends no click when the pointer is cancelled (iOS gesture interception)', async () => {
    const h = setup();
    await goOnline(h);
    const canvas = canvasOf(h);
    let pointerId = -1;
    canvas.addEventListener('pointerdown', (e) => (pointerId = e.pointerId));
    const at = centre(canvas);
    await mouseDown(at.x, at.y);
    canvas.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId }));
    await mouseUp();
    expect(h.sent.some((m) => m.type === 'input_mouse' && m.eventType === 'mousePressed')).toBe(false);
  });

  it('sends wheel scrolls for a drag past the tap threshold, and no click', async () => {
    const h = setup();
    await goOnline(h);
    const { width, height } = canvasOf(h).getBoundingClientRect();
    const scale = Math.min(width, height) / 8;
    await drag(centre(canvasOf(h)), [0, 30]);
    // Inverted to touch-natural wheel direction.
    expect(h.sent).toContainEqual(
      expect.objectContaining({ type: 'input_mouse', eventType: 'mouseWheel', x: near(4), y: near(4 + 30 / scale), deltaY: near(-30 / scale) }),
    );
    expect(h.sent.some((m) => m.type === 'input_mouse' && m.eventType === 'mousePressed')).toBe(false);
  });

  it('keeps scrolling when the drag leaves the canvas', async () => {
    const h = setup();
    await goOnline(h);
    const { width, height } = canvasOf(h).getBoundingClientRect();
    const below = height / 2 + 20;
    await drag(centre(canvasOf(h)), [0, 30], [0, below]);
    const scrolled = h.sent.reduce((sum, m) => sum + (m.type === 'input_mouse' ? (m.deltaY ?? 0) : 0), 0);
    expect(scrolled).toBeCloseTo(-below / (Math.min(width, height) / 8), 1);
  });

  it('sends key events for a keyboard-bar tap', async () => {
    const h = setup();
    await goOnline(h);
    await fireEvent.click(screen.getByText('⏎'));
    expect(h.sent).toContainEqual({ type: 'input_keyboard', eventType: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13, modifiers: 0 });
    expect(h.sent).toContainEqual({ type: 'input_keyboard', eventType: 'keyUp', key: 'Enter', code: 'Enter', text: '', windowsVirtualKeyCode: 13, modifiers: 0 });
  });

  // The bar's back-tab key exists for the terminal's sake; in a browser the natural
  // equivalent is Shift+Tab, which moves field focus backwards.
  it('sends a shifted Tab for a keyboard-bar back-tab tap', async () => {
    const h = setup();
    await goOnline(h);
    await fireEvent.click(screen.getByText('\u21e4'));
    expect(h.sent).toContainEqual({ type: 'input_keyboard', eventType: 'keyDown', key: 'Tab', code: 'Tab', text: '', windowsVirtualKeyCode: 9, modifiers: 8 });
    expect(h.sent).toContainEqual({ type: 'input_keyboard', eventType: 'keyUp', key: 'Tab', code: 'Tab', text: '', windowsVirtualKeyCode: 9, modifiers: 8 });
  });

  const typedKeys = (sent: BrowserClientMessage[]) =>
    sent.filter((m) => m.type === 'input_keyboard' && m.eventType === 'keyDown').map((m) => (m as { key: string }).key);

  it('raises the soft keyboard on the hidden input from the keyboard button', async () => {
    const { container } = setup();
    await fireEvent.click(screen.getByRole('button', { name: 'Keyboard' }));
    expect(document.activeElement).toBe(container.querySelector('.type-input'));
  });

  // The reported bug: an Android keyboard's keydown is "Unidentified"; the text is in the field.
  it('sends what the soft keyboard typed into the hidden input', async () => {
    const h = setup();
    await goOnline(h);
    const field = h.container.querySelector('.type-input') as HTMLInputElement;
    await fireEvent.keyDown(field, { key: 'Unidentified', keyCode: 229 });
    field.value = 'hé';
    await fireEvent.input(field);
    expect(typedKeys(h.sent)).toEqual(['h', 'é']);
  });

  it('starts the hidden input over after a tap on the page', async () => {
    const h = setup();
    await goOnline(h);
    const field = h.container.querySelector('.type-input') as HTMLInputElement;
    field.value = 'abc';
    await fireEvent.input(field);
    await drag(centre(canvasOf(h)));
    expect(field.value).toBe('');
  });

  it('shows the ended state with a retry that reopens the stream', async () => {
    const h = setup();
    h.handlers().endedReason?.('closed');
    h.handlers().onState('ended');
    await tick();
    expect(screen.getByText(/session ended/i)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(h.stream.open).toHaveBeenCalledTimes(2);
  });

  it('labels a not-found end distinctly', async () => {
    const h = setup();
    h.handlers().endedReason?.('not-found');
    h.handlers().onState('ended');
    await tick();
    expect(screen.getByText(/not found/i)).toBeInTheDocument();
  });

  it('closes the view from the back button', async () => {
    const h = setup();
    await fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(h.store.closeBrowserView).toHaveBeenCalled();
  });

  it('sends back/forward for the history nav buttons', async () => {
    const h = setup();
    await goOnline(h);
    await fireEvent.click(screen.getByRole('button', { name: 'Browser back' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Browser forward' }));
    expect(h.sent).toContainEqual({ type: 'back' });
    expect(h.sent).toContainEqual({ type: 'forward' });
  });

  it('Close session sends closeSession and leaves the view via the store', async () => {
    const h = setup();
    await goOnline(h);
    await fireEvent.click(screen.getByRole('button', { name: 'Close session' }));
    expect(h.sent).toContainEqual({ type: 'closeSession' });
    expect(h.store.browserSessionClosed).toHaveBeenCalled();
  });

  it('sends setViewport with the canvas CSS size when the stream comes online', async () => {
    const h = setup();
    h.handlers().onState('online');
    const { width, height } = canvasOf(h).getBoundingClientRect();
    expect(width).toBeGreaterThan(300);
    expect(height).toBeGreaterThan(300);
    expect(h.sent).toContainEqual({ type: 'setViewport', width: Math.round(width), height: Math.round(height) });
  });

  it('labels an opened-elsewhere end as opened on another device, with a Retry', async () => {
    const h = setup();
    h.handlers().endedReason?.('opened-elsewhere');
    h.handlers().onState('ended');
    await tick();
    expect(screen.getByText('Opened on another device.')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(h.stream.open).toHaveBeenCalledTimes(2);
  });
});

describe('BrowserView — French', () => {
  afterEach(() => setLanguage('en'));

  it('words an ended session in French', async () => {
    setLanguage('fr');
    const h = setup();
    h.handlers().endedReason?.('opened-elsewhere');
    h.handlers().onState('ended');
    await tick();
    expect(screen.getByText('Ouverte sur un autre appareil.')).toBeInTheDocument();
  });
});
