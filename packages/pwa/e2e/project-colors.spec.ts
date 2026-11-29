import { test, expect } from '@playwright/test';
import { DEFAULT_WORKSPACES, seedMachine, startFakeAgent, type FakeAgent } from './fake-agent';
import { projectColor } from '../src/core/project-colors';

let agent: FakeAgent;

// `demo` comes from an agent that sends its project and a declared color; `other` carries no
// project, as from an agent without `projectColors`. This proves `project` survives the zod parse
// and reaches the row: the schema strips an undeclared field silently.
test.beforeAll(async () => {
  const [demo, other] = DEFAULT_WORKSPACES.map((w) => ({ ...w }));
  agent = await startFakeAgent([
    { ...demo!, project: { root: '/home/u/workspace/demo', color: '#1c805a', source: 'project' } },
    other!,
  ]);
});
test.afterAll(async () => {
  await agent.close();
});

const rgb = (hex: string) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
};

test("a row's project name takes its project's color once Project colors is on", async ({ page }) => {
  await seedMachine(page, agent, { defaultPath: '/home/u/workspace' });
  await page.addInitScript(() => localStorage.setItem('tarfa.projectColors', '1'));
  await page.goto('/');

  const expected = rgb(projectColor({ label: 'demo', color: '#1c805a', source: 'project' }));
  const demoPath = page.locator('li', { hasText: 'demo' }).first().locator('.path');
  await expect(demoPath).toHaveCSS('color', expected);

  const otherPath = page.locator('li', { hasText: 'other' }).first().locator('.path');
  await expect(otherPath).not.toHaveCSS('color', expected);
  await expect(otherPath).not.toHaveClass(/colored/);
});

test('rows keep their usual look with Project colors off', async ({ page }) => {
  await seedMachine(page, agent, { defaultPath: '/home/u/workspace' });
  await page.goto('/');
  await expect(page.locator('li', { hasText: 'demo' }).first().locator('.path')).not.toHaveClass(/colored/);
});
