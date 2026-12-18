import { test, expect } from '@playwright/test';
import { DEFAULT_WORKSPACES, seedMachine, startFakeAgent } from './fake-agent';
import { openWorkspaceMenu } from './drawer';

const claudeRows = DEFAULT_WORKSPACES.map((w) => ({ ...w, command: 'claude' }));

test('the lead switch moves the one lead from a workspace to another', async ({ page }) => {
  const agent = await startFakeAgent([{ ...claudeRows[0]!, lead: true }, claudeRows[1]!]);
  try {
    await seedMachine(page, agent);
    await page.goto('/');
    const demo = page.locator('li', { hasText: 'demo' });
    const other = page.locator('li', { hasText: 'other' });
    await expect(demo.getByTestId('lead')).toBeVisible();
    await expect(other.getByTestId('lead')).toHaveCount(0);

    await page.getByText('other', { exact: true }).click();
    await openWorkspaceMenu(page);
    await page.getByRole('button', { name: 'Make it the lead' }).click();
    await expect(page.getByRole('button', { name: /Lead — speaks for you/, pressed: true })).toBeVisible();
    await page.getByRole('button', { name: 'Dismiss menu' }).click();
    await page.getByRole('button', { name: 'Back' }).click();
    await expect(other.getByTestId('lead')).toBeVisible();
    await expect(demo.getByTestId('lead')).toHaveCount(0);
  } finally {
    await agent.close();
  }
});

test('a shell offers no lead switch', async ({ page }) => {
  const agent = await startFakeAgent();
  try {
    await seedMachine(page, agent);
    await page.goto('/');
    await page.getByText('other', { exact: true }).click();
    await openWorkspaceMenu(page);
    await expect(page.getByRole('button', { name: /mark urgent/i })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Make it the lead' })).toHaveCount(0);
  } finally {
    await agent.close();
  }
});

test('the checkbox of the new workspace form creates the lead', async ({ page }) => {
  const agent = await startFakeAgent();
  try {
    await seedMachine(page, agent);
    await page.goto('/');
    await page.getByRole('button', { name: 'New' }).first().click();
    await page.getByTestId('path').fill('/home/u/workspace/pilot');
    await page.getByTestId('lead-switch').check();
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(page.getByTestId('lead-switch')).toHaveCount(0);
    await page.getByRole('button', { name: 'Back' }).click();
    await expect(page.locator('li', { hasText: 'pilot' }).getByTestId('lead')).toBeVisible();
  } finally {
    await agent.close();
  }
});
