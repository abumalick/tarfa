import { test, expect, type Page } from '@playwright/test';
import { DEFAULT_WORKSPACES, seedMachine, startFakeAgent, type FakeAgent } from './fake-agent';

async function openNewWorkspace(page: Page, agent: FakeAgent): Promise<void> {
  await seedMachine(page, agent, { defaultPath: '/home/u/workspace' });
  await page.goto('/');
  await page.getByRole('button', { name: /^new$/i }).click();
  await expect(page.getByRole('heading', { name: /new workspace/i })).toBeVisible();
}

test.describe('against an agent that can start boxes', () => {
  let agent: FakeAgent;
  test.beforeAll(async () => {
    const [demo, other] = DEFAULT_WORKSPACES.map((w) => ({ ...w }));
    agent = await startFakeAgent([{ ...demo!, command: 'box', box: 'boxed-name-1' }, other!]);
    agent.boxes = true;
  });
  test.afterAll(async () => {
    await agent.close();
  });

  // The field has to survive the zod parse on its way to the row (CLAUDE.md, a new Workspace field).
  test('a boxed workspace carries the box pill, without the box name; others none', async ({ page }) => {
    await seedMachine(page, agent);
    await page.goto('/');
    const demoRow = page.locator('li', { hasText: 'demo' }).first();
    await expect(demoRow.getByTestId('boxed')).toHaveText('box');
    await expect(demoRow).not.toContainText('boxed-name-1');
    await expect(page.locator('li', { hasText: 'other' }).first().getByTestId('boxed')).toHaveCount(0);
  });

  test('the create form offers the switch for Claude only, and a ticked one creates a boxed workspace', async ({ page }) => {
    await openNewWorkspace(page, agent);
    const sw = page.getByRole('switch', { name: 'Run in a box' });
    await expect(sw).toBeVisible();
    await page.getByRole('radio', { name: 'Bash' }).check();
    await expect(sw).toHaveCount(0);
    await page.getByRole('radio', { name: 'Claude' }).check();
    await sw.check();
    await page.getByTestId('path').fill('demo');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await expect
      .poll(() => agent.created.at(-1))
      .toEqual({ projectPath: '/home/u/workspace/demo', command: "claude --model 'opus[1m]'", box: true });
  });

  test('a switch ticked and then hidden by another command sends no box', async ({ page }) => {
    await openNewWorkspace(page, agent);
    await page.getByRole('switch', { name: 'Run in a box' }).check();
    await page.getByRole('radio', { name: 'Bash' }).check();
    await page.getByTestId('path').fill('demo');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await expect.poll(() => agent.created.at(-1)).toEqual({ projectPath: '/home/u/workspace/demo', command: 'bash' });
  });
});

test.describe('against an agent without boxes', () => {
  let agent: FakeAgent;
  test.beforeAll(async () => {
    agent = await startFakeAgent();
  });
  test.afterAll(async () => {
    await agent.close();
  });

  test('the create form shows no box switch', async ({ page }) => {
    await openNewWorkspace(page, agent);
    await expect(page.getByRole('radio', { name: 'Claude' })).toBeChecked();
    await expect(page.getByRole('button', { name: 'Create', exact: true })).toBeVisible();
    await expect(page.getByRole('switch', { name: 'Run in a box' })).toHaveCount(0);
  });
});
