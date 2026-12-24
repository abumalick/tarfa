import { test, expect } from '@playwright/test';
import { machineEntry, seedMachine, startFakeAgent, type FakeAgent } from './fake-agent';

let agent: FakeAgent;

test.beforeAll(async () => {
  agent = await startFakeAgent();
});
test.afterAll(async () => {
  await agent.close();
});

// The workspace name alone does not say which project a terminal belongs to, so the header
// carries the project on a line above it, shortened against the machine's root like the list.
test('the terminal header names the project above the workspace', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seedMachine(page, agent, { defaultPath: '/home/u/workspace' });
  await page.goto('/');

  await page.locator('button.row', { hasText: 'demo' }).first().click();
  await expect(page.locator('.xterm-rows').filter({ hasText: 'TARFA_READY' })).toBeVisible();

  await expect(page.getByTestId('header-project')).toHaveText('demo');
  await expect(page.getByTestId('header-name')).toHaveText('demo');
  await expect(page.getByTestId('header-machine')).toHaveCount(0);
  await expect(page.locator('.terminal-screen header').getByTestId('workspace-id')).toHaveText('perch-demo');
  if (process.env.HEADER_SHOT) await page.locator('.terminal-screen header').screenshot({ path: process.env.HEADER_SHOT });
});

// A portrait tablet (601px wide) has room for the status beside the title, so the header
// carries it and the drawer drops it; a phone keeps it in the drawer.
for (const { width, inHeader } of [
  { width: 601, inHeader: true },
  { width: 390, inHeader: false },
]) {
  test(`at ${width}px the status picker is ${inHeader ? 'in the header' : 'in the drawer'}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    await seedMachine(page, agent);
    await page.goto('/');

    await page.locator('button.row', { hasText: 'demo' }).first().click();
    await expect(page.locator('.xterm-rows').filter({ hasText: 'TARFA_READY' })).toBeVisible();

    const header = page.locator('.terminal-screen header');
    await expect(header.getByRole('button', { name: /^activity:/i })).toHaveCount(inHeader ? 1 : 0);
    await expect(page.getByTestId('header-name')).toBeVisible();

    await page.getByRole('button', { name: 'Menu' }).click();
    const drawer = page.getByRole('dialog', { name: 'Workspace actions' });
    await expect(drawer.getByRole('button', { name: 'Files' })).toBeVisible();
    await expect(drawer.getByRole('button', { name: /^activity:/i })).toHaveCount(inHeader ? 0 : 1);
  });
}

// "Next" walks the sessions that may need the user without going back to the list: in the
// header from 601px, in the drawer on a phone. both need you; it cycles.
for (const { width, inHeader } of [
  { width: 601, inHeader: true },
  { width: 390, inHeader: false },
]) {
  test(`at ${width}px Next opens the next workspace from the ${inHeader ? 'header' : 'drawer'}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    await seedMachine(page, agent);
    await page.goto('/');

    await page.locator('button.row', { hasText: 'demo' }).first().click();
    await expect(page.getByTestId('header-name')).toHaveText('demo');

    const next = async () => {
      if (inHeader) await page.locator('.terminal-screen header').getByRole('button', { name: 'Next workspace' }).click();
      else {
        await page.getByRole('button', { name: 'Menu' }).click();
        await page.getByRole('dialog', { name: 'Workspace actions' }).getByRole('button', { name: 'Next workspace' }).click();
      }
    };
    await next();
    await expect(page.getByTestId('header-name')).toHaveText('other');
    await expect(page.locator('.terminal-screen header').getByTestId('workspace-id')).toHaveText('perch-other');
    await expect(page.locator('.xterm-rows').filter({ hasText: 'TARFA_READY perch-other' })).toBeVisible();
    await next();
    await expect(page.getByTestId('header-name')).toHaveText('demo');
  });
}

// The tightest title line: a machine pill, the longest id an agent gives out and a deep path. The
// path gives way, then the machine, then the id's folder part, never its number. From 601px the
// stage and status share the row; just past 980px the list and every control do too.
for (const width of [360, 601, 980, 1024]) {
  test(`at ${width}px a long id fits the header, its number whole`, async ({ page }) => {
    const id = 'a-twenty-letter-slug-12';
    const long = await startFakeAgent([
      { machineId: 'agent-machine-id', id, name: 'busy', projectPath: '/home/u/workspace/a/deeply/nested/project', command: 'claude', createdAt: 1, lastActivityAt: 1, status: 'needs-feedback', stage: { name: 'In progress', kind: 'active', since: 1 } },
    ]);
    long.stages = [{ name: 'In progress', kind: 'active' }];
    try {
      await page.setViewportSize({ width, height: 1000 });
      await page.addInitScript(() => localStorage.setItem('tarfa.stagesView', '1'));
      await page.addInitScript(
        (entries) => localStorage.setItem('tarfa.machines', JSON.stringify(entries)),
        [await machineEntry(long, { id: 'long', name: 'a-long-machine-name' }), await machineEntry(agent, { id: 'dev', name: 'dev' })],
      );
      await page.goto('/');
      await page.locator('button.row', { hasText: 'busy' }).click();

      const header = page.locator('.terminal-screen header');
      await expect(header.getByTestId('workspace-id')).toHaveText(id);
      await expect(header.getByRole('button', { name: 'Stage: In progress' })).toHaveCount(width > 600 ? 1 : 0);
      const fit = await header.evaluate((el) => {
        const line = el.querySelector('.project-line')!.getBoundingClientRect();
        const pill = el.querySelector('.workspace-id')!.getBoundingClientRect();
        const number = el.querySelector('.id-number')!.getBoundingClientRect();
        const text = document.createRange();
        const folder = el.querySelector('.id-folder')!;
        text.selectNodeContents(folder);
        const cut = text.getBoundingClientRect().width - folder.getBoundingClientRect().width > 0.001;
        return { pathFirst: !cut || el.querySelector('.project')!.clientWidth <= 1, number: number.width > 0 && number.right <= pill.right, pill: pill.right <= line.right + 0.5, page: document.documentElement.scrollWidth <= innerWidth };
      });
      expect(fit).toEqual({ pathFirst: true, number: true, pill: true, page: true });
      if (process.env.HEADER_SHOT) await header.screenshot({ path: `${process.env.HEADER_SHOT}-${width}.png` });
    } finally {
      await long.close();
    }
  });
}
