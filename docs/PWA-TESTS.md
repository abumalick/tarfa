# PWA tests: which layer

Three layers, all in the gate. Take the first that can really fail when the code breaks.

| Layer | File | For |
|---|---|---|
| jsdom | `src/**/*.test.ts` | logic, and components whose outcome is text, attributes, callbacks or store calls. The default |
| browser | `src/**/*.browser.test.ts` | one component whose behaviour depends on the browser: layout and sizes, a real pointer (drag, capture, leaving the element), canvas pixels, image loading |
| e2e | `e2e/*.spec.ts` | the built app against a fake agent: a flow across screens, the connection, the service worker, the CSP |

**Write a browser test when the jsdom one would have to fake the thing under test**: a
hand-written `getBoundingClientRect`, a stubbed canvas, a drag that relies on the
`setPointerCapture` jsdom lacks. (A synthetic `PointerEvent` with coordinates is fine in jsdom when
neither capture nor what lies under the pointer matters.) Such a test stays green when the code breaks: with the canvas
offset, the pointer capture of the drag handle and of the cursor pad, or the pinch and the double tap
of the image viewer removed, not one jsdom test failed, and the e2e missed three of those five.

**Otherwise stay in jsdom.** Most component tests pass in either, so moving them proves nothing more,
costs memory, and makes the suite wait on a browser. Keep one file per layer: `Foo.test.ts` for the
rest of the component, `Foo.browser.test.ts` for what needs the browser.

## Writing one

- Same tools as in jsdom: `render` and `screen` from Testing Library, `vi`, jest-dom's matchers.
- `toHaveTextContent` takes no pattern here: Vitest's browser types narrow it to a string. Use
  `expect(el.textContent).toMatch(/…/)`.
- Real input: `drag`, `mouseDown`, `mouseMove`, `mouseUp` and `centre` in
  `src/lib/real-mouse.test-support.ts`, and `userEvent` from `vitest/browser` for the keyboard, wheel
  and double click. `fireEvent` is fine for a plain click.
- Assert on the outcome (a pixel, a position, a message sent), not on how many events arrived: the
  browser decides that.
- Make the pointer leave the element when capture matters, and stay on it when it does not: a move
  that lands elsewhere is never seen, and the test passes for the wrong reason.
- Check it: break the code it covers and see it fail.

## What it cannot do

- Several fingers, or the browser cancelling a gesture: Playwright drives one mouse. Those events stay
  synthetic, with a comment (see the pinch in `ImageViewer.browser.test.ts`).
- Android: the engine is WebKit, as in the e2e. The Android keyboard, `visualViewport` and the soft
  keyboard are still for the device.

## Running

- `pnpm --filter @tarfa/pwa test` runs both projects; `--project browser` or `--project jsdom` one.
- It needs Playwright's WebKit: `pnpm --filter @tarfa/pwa exec playwright install webkit`, once per
  machine and again after a Playwright upgrade.
- Worktrees do not clash: a second run takes the next free port.
- One page at a time (`fileParallelism: false` in `vitest.browser.ts`), beside the jsdom workers.
