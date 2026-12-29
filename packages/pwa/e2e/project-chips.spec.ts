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

test('chips show only the picked projects, and All shows every one again', async ({ page }) => {
  await seedMachine(page, agent, { defaultPath: '/home/u/workspace' });
  await page.addInitScript(() => localStorage.setItem('tarfa.projectSpotlight', '1'));
  await page.goto('/');

  const demoRow = page.locator('li', { hasText: 'demo' }).first().locator('.row');
  const otherRow = page.locator('li', { hasText: 'other' }).first().locator('.row');
  const all = page.getByRole('button', { name: 'Show all projects' });
  await expect(all).toHaveAttribute('aria-pressed', 'true');

  await page.getByRole('button', { name: 'Show demo' }).click();
  await expect(otherRow).toHaveCount(0);
  await expect(demoRow).toBeVisible();
  await expect(all).toHaveAttribute('aria-pressed', 'false');

  await page.getByRole('button', { name: 'Show other' }).click();
  await expect(otherRow).toBeVisible();
  await expect(demoRow).toBeVisible();

  await page.getByRole('button', { name: 'Show other' }).click();
  await expect(otherRow).toHaveCount(0);
  await all.click();
  await expect(otherRow).toBeVisible();
});

test('a top folder picks all its projects at once', async ({ page }) => {
  // The parent of `workspace` as the base puts both projects in one top folder.
  await seedMachine(page, agent, { defaultPath: '/home/u' });
  await page.addInitScript(() => localStorage.setItem('tarfa.projectSpotlight', '1'));
  await page.goto('/');

  const demo = page.getByRole('button', { name: 'Show workspace/demo' });
  const other = page.getByRole('button', { name: 'Show workspace/other' });
  await expect(demo).toHaveText('demo');
  await page.getByRole('button', { name: 'Show all of workspace' }).click();
  await expect(demo).toHaveAttribute('aria-pressed', 'true');
  await expect(other).toHaveAttribute('aria-pressed', 'true');

  await other.click();
  await expect(page.locator('li', { hasText: 'other' })).toHaveCount(0);
  await expect(page.locator('li', { hasText: 'demo' }).first()).toBeVisible();
});

test('no chips without the switch', async ({ page }) => {
  await seedMachine(page, agent, { defaultPath: '/home/u/workspace' });
  await page.goto('/');
  await expect(page.locator('li', { hasText: 'demo' }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /^Show / })).toHaveCount(0);
});
