import { test, expect } from '@playwright/test';
import { HEADERS_REVISION_META, headersRevision } from '../src/core/security-headers';

// Without it in the page, an installed app never sees a change to the headers alone.
test('the built page carries the headers revision', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator(`meta[name="${HEADERS_REVISION_META}"]`)).toHaveAttribute('content', headersRevision());
});
