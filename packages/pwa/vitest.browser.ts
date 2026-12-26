/// <reference types="@vitest/browser/providers/playwright" />
import type { TestProjectInlineConfiguration } from 'vitest/config';
import type { BrowserCommand } from 'vitest/node';

export type MouseStep =
  | { type: 'move'; x: number; y: number }
  | { type: 'down' | 'up' }
  | { type: 'wheel'; deltaY: number };

// Real mouse input, in the test page's own coordinates: `userEvent` can only click or drag onto
// an element, and Playwright's mouse works on the outer page, which holds the tests in a (possibly
// scaled) iframe.
const mouse: BrowserCommand<[steps: MouseStep[]]> = async (ctx, steps) => {
  const frame = await ctx.frame();
  const box = (await (await frame.frameElement()).boundingBox())!;
  const scale = box.width / (await frame.evaluate(() => window.innerWidth));
  for (const step of steps) {
    if (step.type === 'move') await ctx.page.mouse.move(box.x + step.x * scale, box.y + step.y * scale);
    else if (step.type === 'wheel') await ctx.page.mouse.wheel(0, step.deltaY);
    else await ctx.page.mouse[step.type]();
  }
};

declare module '@vitest/browser/context' {
  interface BrowserCommands {
    mouse: (steps: MouseStep[]) => Promise<void>;
  }
}

// `*.browser.test.ts`: component tests that need layout, a real pointer or a canvas, which jsdom
// does not have. WebKit, like the e2e (see playwright.config.ts).
export const browserProject: TestProjectInlineConfiguration = {
  extends: true,
  test: {
    name: 'browser',
    include: ['src/**/*.browser.test.ts'],
    setupFiles: ['./vitest-setup.browser.ts'],
    browser: {
      enabled: true,
      provider: 'playwright',
      headless: true,
      // One page at a time: this WebKit runs beside the jsdom workers, and a project cannot set its
      // own maxWorkers. Guarded by deploy/parallelism-caps.test.sh.
      fileParallelism: false,
      screenshotFailures: false,
      viewport: { width: 390, height: 700 },
      instances: [{ browser: 'webkit' }],
      commands: { mouse },
    },
  },
};
