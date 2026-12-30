import { test, expect } from '@playwright/test';
import { seedMachine, startFakeAgent, type FakeAgent } from './fake-agent';

let agent: FakeAgent;

test.beforeEach(async () => {
  agent = await startFakeAgent();
  agent.ended.push(
    { id: 'perch-gone', name: 'Fix login', projectPath: '/home/u/workspace/api', endedAt: Date.now() - 2 * 3_600_000, resumable: true },
    { id: 'perch-codex', name: 'Codex task', projectPath: '/home/u/workspace/api', endedAt: Date.now() - 3 * 86_400_000, resumable: false },
  );
});
test.afterEach(async ({ page }) => {
  await page.close();
  await agent.close();
});

// A workspace whose process ended without a close (killed for memory, a crash) is listed
// folded at the end of the home list, with a way back into its conversation.
test('recently ended workspaces fold behind a row, and Resume opens one', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seedMachine(page, agent);
  await page.goto('/');

  const toggle = page.getByRole('button', { name: /recently ended · 2/i });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByText('Fix login')).toHaveCount(0);

  await toggle.click();
  await expect(page.getByRole('link', { name: 'Why did it end?' })).toHaveAttribute(
    'href',
    'https://github.com/abumalick/tarfa/blob/main/docs/SETUP-MACHINE.md#2-keep-one-runaway-job-from-freezing-the-machine',
  );
  const gone = page.getByTestId('ended-row').filter({ hasText: 'Fix login' });
  await expect(gone).toContainText('2h ago');
  const codex = page.getByTestId('ended-row').filter({ hasText: 'Codex task' });
  await expect(codex).toContainText("Can't be resumed");
  await expect(codex.getByRole('button')).toHaveCount(0);

  await gone.getByRole('button', { name: 'Resume Fix login' }).click();
  await expect(page.locator('.xterm-rows').filter({ hasText: 'TARFA_READY perch-gone' })).toBeVisible();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('button', { name: /recently ended · 1/i })).toBeVisible();
});

test.describe('in French', () => {
  test.use({ locale: 'fr-FR' });
  test('the group speaks French', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await seedMachine(page, agent);
    await page.goto('/');
    await page.getByRole('button', { name: /terminés récemment · 2/i }).click();
    await expect(page.getByRole('link', { name: 'Pourquoi s’est-il arrêté ?' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Reprendre Fix login' })).toBeVisible();
    await expect(page.getByText('Impossible à reprendre')).toBeVisible();
  });
});
