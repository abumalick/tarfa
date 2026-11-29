import { test, expect } from '@playwright/test';
import { DEFAULT_WORKSPACES, seedMachine, startFakeAgent, type FakeAgent } from './fake-agent';

let agent: FakeAgent;

test.beforeAll(async () => {
  const [demo, other] = DEFAULT_WORKSPACES.map((w) => ({ ...w }));
  agent = await startFakeAgent([
    { ...demo!, project: { root: '/home/u/workspace/demo' } },
    { ...other!, project: { root: '/home/u/workspace/other' } },
  ]);
});
test.afterAll(async () => {
  await agent.close();
});

test("a chip fades every other project's rows and a second tap brings them back", async ({ page }) => {
  await seedMachine(page, agent, { defaultPath: '/home/u/workspace' });
  await page.addInitScript(() => localStorage.setItem('tarfa.projectSpotlight', '1'));
  await page.goto('/');

  const demoRow = page.locator('li', { hasText: 'demo' }).first().locator('.row');
  const otherRow = page.locator('li', { hasText: 'other' }).first().locator('.row');
  const chip = page.getByRole('button', { name: 'Spotlight demo' });

  await chip.click();
  await expect(chip).toHaveAttribute('aria-pressed', 'true');
  await expect(otherRow).toHaveClass(/\bdim\b/);
  await expect(otherRow).toBeVisible();
  await expect(demoRow).not.toHaveClass(/\bdim\b/);

  await chip.click();
  await expect(otherRow).not.toHaveClass(/\bdim\b/);
});

test('several chips light together and Clear brings every row back', async ({ page }) => {
  await seedMachine(page, agent, { defaultPath: '/home/u/workspace' });
  await page.addInitScript(() => localStorage.setItem('tarfa.projectSpotlight', '1'));
  await page.goto('/');

  const demoRow = page.locator('li', { hasText: 'demo' }).first().locator('.row');
  const otherRow = page.locator('li', { hasText: 'other' }).first().locator('.row');
  await page.getByRole('button', { name: 'Spotlight demo' }).click();
  await page.getByRole('button', { name: 'Spotlight other' }).click();
  await expect(demoRow).not.toHaveClass(/\bdim\b/);
  await expect(otherRow).not.toHaveClass(/\bdim\b/);

  await page.getByRole('button', { name: 'Spotlight other' }).click();
  await expect(otherRow).toHaveClass(/\bdim\b/);
  await page.getByRole('button', { name: 'Clear the spotlight' }).click();
  await expect(otherRow).not.toHaveClass(/\bdim\b/);
  await expect(page.getByRole('button', { name: 'Clear the spotlight' })).toHaveCount(0);
});

test('no chips without the switch', async ({ page }) => {
  await seedMachine(page, agent, { defaultPath: '/home/u/workspace' });
  await page.goto('/');
  await expect(page.locator('li', { hasText: 'demo' }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /^Spotlight/ })).toHaveCount(0);
});
