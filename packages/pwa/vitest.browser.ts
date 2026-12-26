import type { TestProjectInlineConfiguration } from 'vitest/config';
import { playwright } from '@vitest/browser-playwright';

// `*.browser.test.ts`: component tests that need layout, a real pointer or a canvas, which jsdom
// does not have. WebKit, like the e2e (see playwright.config.ts).
export const browserProject: TestProjectInlineConfiguration = {
  extends: true,
  test: {
    name: 'browser',
    include: ['src/**/*.browser.test.ts'],
    // One page at a time: this WebKit runs beside the jsdom workers.
    // Guarded by deploy/parallelism-caps.test.sh.
    fileParallelism: false,
    browser: {
      enabled: true,
      provider: playwright(),
      headless: true,
      screenshotFailures: false,
      viewport: { width: 390, height: 700 },
      instances: [{ browser: 'webkit' }],
    },
  },
};
