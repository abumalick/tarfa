import { test, expect } from '@playwright/test';
import { DEFAULT_WORKSPACES, seedMachine, startFakeAgent, type FakeAgent } from './fake-agent';

const request = (id: string) => ({
  id,
  workspaceId: 'perch-demo',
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
    agent = await startFakeAgent([{ ...demo!, command: 'box', box: 'boxed-name-1' }, other!]);
  });
  test.afterEach(async () => {
    await agent.close();
  });

  test('shows what the host knows and the box reason as text, and sends the approval', async ({ page }) => {
    await seedMachine(page, agent);
    await page.goto('/');
    await expect(page.locator('li', { hasText: 'demo' }).first()).toBeVisible();
    agent.askGrant(request('g1'));

    const ask = page.getByRole('alertdialog', { name: /demo on .* asks for access/ });
    await expect(ask).toBeVisible();
    await expect(ask).toContainText('Read the production database (role web-dev) for 30 min');
    // The box's words are shown as text, never as markup.
    await expect(ask.getByTestId('grant-reason')).toHaveText('<img src=x onerror=alert(1)> check one invoice row');
    await expect(ask.locator('img')).toHaveCount(0);

    await ask.getByRole('button', { name: 'Approve' }).click();
    await expect(ask).toBeHidden();
    expect(agent.grantDecisions).toEqual([{ id: 'g1', approve: true }]);
  });

  test('a request waiting before the phone connected is shown on connect, and can be denied', async ({ page }) => {
    agent.askGrant(request('g2'));
    await seedMachine(page, agent);
    await page.goto('/');
    const ask = page.getByRole('alertdialog', { name: /demo on .* asks for access/ });
    await expect(ask).toBeVisible();
    await ask.getByRole('button', { name: 'Deny' }).click();
    await expect(ask).toBeHidden();
    expect(agent.grantDecisions).toEqual([{ id: 'g2', approve: false }]);
  });
});
