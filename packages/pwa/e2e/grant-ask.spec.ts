import { test, expect } from '@playwright/test';
import { DEFAULT_WORKSPACES, seedMachine, startFakeAgent, type FakeAgent } from './fake-agent';

const request = (id: string, workspaceId = 'perch-demo') => ({
  id,
  workspaceId,
  role: 'web-dev',
  grant: 'prod-read',
  label: 'Read the production database',
  minutes: 30,
  reason: '<img src=x onerror=alert(1)> check one invoice row',
  askedAt: '2026-12-25T10:00:00.000Z',
});

test.describe('a box asking for a grant', () => {
  let agent: FakeAgent;
  test.beforeEach(async () => {
    const [demo, other] = DEFAULT_WORKSPACES.map((w) => ({ ...w }));
    agent = await startFakeAgent([{ ...demo!, command: 'box', box: 'boxed-name-1' }, { ...other!, command: 'box', box: 'boxed-name-2' }]);
  });
  test.afterEach(async () => {
    await agent.close();
  });

  test('marks the workspace in the list, and asks inside it, with the box reason as text; the approval is sent', async ({ page }) => {
    await seedMachine(page, agent);
    await page.goto('/');
    await expect(page.getByText('demo', { exact: true })).toBeVisible();
    agent.askGrant(request('g1'));

    // Only the asking workspace is marked, and nothing asks over the list.
    await expect(page.getByTestId('grant-waiting')).toHaveCount(1);
    await expect(page.getByTestId('grant-ask')).toHaveCount(0);
    await page.getByText('other', { exact: true }).click();
    await expect(page.getByTestId('grant-ask')).toHaveCount(0);
    await page.getByRole('button', { name: 'Back' }).click();
    await page.getByText('demo', { exact: true }).click();

    const ask = page.getByRole('group', { name: 'This box asks for access' });
    await expect(ask).toBeVisible();
    await expect(ask).toContainText('Read the production database (role web-dev) for 30 min');
    // The box's words are shown as text, never as markup.
    await expect(ask.getByTestId('grant-reason')).toHaveText('<img src=x onerror=alert(1)> check one invoice row');
    await expect(ask.locator('img')).toHaveCount(0);

    await ask.getByRole('button', { name: 'Approve' }).click();
    await expect(ask).toBeHidden();
    expect(agent.grantDecisions).toEqual([{ id: 'g1', approve: true }]);
  });

  test('a request waiting before the phone connected is still there, its history shows it, and it can be denied', async ({ page }) => {
    agent.askGrant(request('g2'));
    agent.grantRuns.push({ workspaceId: 'perch-demo', at: '2026-12-25T09:00:00.000Z', grant: 'prod-read', command: ['sql'], stdin: 'select 1', code: 0 });
    await seedMachine(page, agent);
    await page.goto('/');
    await page.getByText('demo', { exact: true }).click();
    const ask = page.getByRole('group', { name: 'This box asks for access' });
    await expect(ask).toBeVisible();

    await ask.getByRole('button', { name: 'History' }).click();
    const history = page.getByRole('dialog', { name: 'Grant history' });
    await expect(history.getByRole('listitem')).toHaveCount(2);
    await expect(history).toContainText('Waiting for your decision');
    await expect(history).toContainText('select 1');
    await history.getByRole('button', { name: 'Close' }).click();

    await ask.getByRole('button', { name: 'Deny' }).click();
    await expect(ask).toBeHidden();
    expect(agent.grantDecisions).toEqual([{ id: 'g2', approve: false }]);

    // The menu opens the same history, now with the denial.
    await page.getByRole('button', { name: 'Menu' }).click();
    await page.getByRole('button', { name: 'Grant history' }).click();
    await expect(page.getByRole('dialog', { name: 'Grant history' })).toContainText('Denied');
  });
});
