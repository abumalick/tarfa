import { test, expect } from '@playwright/test';
import { HEADERS_REVISION_META, headersRevision } from '../src/core/security-headers';

// Without it in the page, an installed app never sees a change to the headers alone.
test('the page carries the revision of the headers it is served with', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator(`meta[name="${HEADERS_REVISION_META}"]`)).toHaveAttribute('content', headersRevision());
});
