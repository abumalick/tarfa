import { test, expect, type Page } from '@playwright/test';
import { DEFAULT_WORKSPACES, seedMachine, startFakeAgent } from './fake-agent';
import { openWorkspaceMenu } from './drawer';

const offerLead = (page: Page) => page.addInitScript(() => localStorage.setItem('tarfa.offerLead', '1'));
const claudeRows = DEFAULT_WORKSPACES.map((w) => ({ ...w, command: 'claude' }));

test('the lead switch moves the one lead from a workspace to another', async ({ page }) => {
  const agent = await startFakeAgent([{ ...claudeRows[0]!, lead: true }, claudeRows[1]!]);
  try {
    await seedMachine(page, agent);
    await offerLead(page);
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
    await offerLead(page);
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
    await offerLead(page);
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

test('nothing offers a lead until Settings turns it on', async ({ page }) => {
  const agent = await startFakeAgent(claudeRows);
  const openForm = () => page.getByRole('button', { name: 'New' }).first().click();
  try {
    await seedMachine(page, agent);
    await page.goto('/');
    await page.getByText('other', { exact: true }).click();
    await openWorkspaceMenu(page);
    await expect(page.getByRole('button', { name: /mark urgent/i })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Make it the lead' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Dismiss menu' }).click();
    await page.getByRole('button', { name: 'Back' }).click();
    await openForm();
    await expect(page.getByRole('radio', { name: 'Sonnet' })).toBeVisible();
    await expect(page.getByTestId('lead-switch')).toHaveCount(0);
    await page.getByRole('button', { name: 'Back' }).click();

    await page.getByRole('button', { name: 'Settings' }).click();
    await page.getByRole('switch', { name: 'Lead workspace' }).click();
    await page.getByRole('button', { name: 'Back' }).click();
    await openForm();
    await expect(page.getByTestId('lead-switch')).toBeVisible();
  } finally {
    await agent.close();
  }
});

test('with the setting off, a workspace that leads still shows it and can be stopped', async ({ page }) => {
  const agent = await startFakeAgent([claudeRows[0]!, { ...claudeRows[1]!, lead: true }]);
  try {
    await seedMachine(page, agent);
    await page.goto('/');
    const other = page.locator('li', { hasText: 'other' });
    await expect(other.getByTestId('lead')).toBeVisible();
    await page.getByText('other', { exact: true }).click();
    await openWorkspaceMenu(page);
    const lead = page.getByRole('button', { name: /Lead — speaks for you/, pressed: true });
    await lead.click();
    await expect(lead).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Make it the lead' })).toHaveCount(0);
  } finally {
    await agent.close();
  }
});
