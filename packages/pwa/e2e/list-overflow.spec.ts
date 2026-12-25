import { test, expect, type Page } from '@playwright/test';
import { machineEntry, seedMachine, startFakeAgent, type FakeAgent } from './fake-agent';

let agent: FakeAgent;

// A workspace whose name is far longer than a phone screen. The row's `.name` ellipsizes,
// but only if every flex/grid ancestor can shrink — a missing `min-width: 0` on `.name-line`
// lets the name push the row past the viewport and the whole page scrolls sideways.
test.beforeAll(async () => {
  agent = await startFakeAgent([
    {
      machineId: 'agent-machine-id',
      id: 'perch-long',
      name: 'a-very-long-workspace-session-name-that-keeps-going-and-going-forever',
      projectPath: '/home/u/workspace/a/deeply/nested/and/quite/long/project/path/here',
      command: 'bash',
      createdAt: 1,
      lastActivityAt: 1,
      status: 'needs-feedback',
    },
  ]);
});
test.afterAll(async () => {
  await agent.close();
});

async function seed(page: Page, agent: FakeAgent): Promise<void> {
  await seedMachine(page, agent, { defaultPath: '/home/u/workspace' });
}

// iPhone-class viewport: the single-pane mobile layout (wide sidebar kicks in at ≥1024px).
test.use({ viewport: { width: 390, height: 844 } });

test('workspace list does not scroll horizontally with a long-named session', async ({ page }) => {
  await seed(page, agent);
  await page.goto('/');

  await expect(page.locator('li .name')).toBeVisible();

  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
});

// The busiest rows a phone shows: two machines (so each row carries a machine pill), a child
// waiting on its orchestrator ("Needs orchestrator") with the longest id an agent gives out, and
// the status age.
test.describe('crowded rows', () => {
  let dev: FakeAgent;
  let mac: FakeAgent;
  const at = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
    machineId: 'agent-machine-id',
    id,
    name: `${id}-a-name-long-enough-to-need-its-ellipsis`,
    projectPath: '/home/u/workspace/a/deeply/nested/project',
    command: 'claude',
    createdAt: 1,
    lastActivityAt: Date.now() - 15 * 3_600_000,
    status,
    ...extra,
  });

  test.beforeAll(async () => {
    dev = await startFakeAgent([
      at('perch-0aaaaa', 'working'),
      at('a-twenty-letter-slug-12', 'working', { parentId: 'perch-0aaaaa', waitingOn: 'parent' }),
      at('perch-3ccccc', 'working', { waitingOn: 'parent' }),
    ]);
    mac = await startFakeAgent([at('a-twenty-letter-slug-1', 'needs-feedback')]);
  });
  test.afterAll(async () => {
    await dev.close();
    await mac.close();
  });

  test('no row and no page overflows', async ({ page }) => {
    await page.addInitScript(
      (entries) => localStorage.setItem('tarfa.machines', JSON.stringify(entries)),
      [await machineEntry(dev, { id: 'dev', name: 'dev' }), await machineEntry(mac, { id: 'mac', name: 'mac' })],
    );
    await page.goto('/');
    await page.getByRole('button', { name: 'Show 1 child workspace' }).click();
    await expect(page.locator('ul.children .row')).toHaveCount(1);
    await expect(page.locator('.row')).toHaveCount(4);
    await expect(page.locator('.row .badge', { hasText: 'Needs orchestrator' })).toHaveCount(2);

    const overflowing = await page.evaluate(() =>
      [...document.querySelectorAll('.row .path-line, .row .name-line')]
        .filter((line) => line.scrollWidth > line.clientWidth)
        .map((line) => `${line.closest('.row')?.querySelector('.name')?.textContent}: ${line.className}`),
    );
    expect(overflowing).toEqual([]);
    // The folder part may shorten; the number tells two workspaces of a folder apart.
    const cut = await page.evaluate(() =>
      [...document.querySelectorAll('.row .workspace-id')]
        .filter((id) => {
          const number = id.querySelector('.id-number')!.getBoundingClientRect();
          return number.width === 0 || number.right > id.getBoundingClientRect().right
            || id.getBoundingClientRect().right > id.closest('.row')!.querySelector('.badge')!.getBoundingClientRect().left;
        })
        .map((id) => id.textContent),
    );
    expect(cut).toEqual([]);
    // While the path still has room to give, the id is whole. Fractional widths: an ellipsis
    // takes less than the pixel scrollWidth rounds to.
    const shortened = await page.evaluate(() =>
      [...document.querySelectorAll('.row')]
        .filter((row) => {
          const folder = row.querySelector('.id-folder')!;
          const text = document.createRange();
          text.selectNodeContents(folder);
          const missing = text.getBoundingClientRect().width - folder.getBoundingClientRect().width;
          return missing > 0.001 && row.querySelector('.path')!.clientWidth > 1;
        })
        .map((row) => row.querySelector('.workspace-id')!.textContent),
    );
    expect(shortened).toEqual([]);
    const { scrollWidth, clientWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
  });
});

// The wide layout's sidebar (240px, 320px from 1024px up) is narrower than a phone, and its rows
// carry the same pills.
test.describe('sidebar rows', () => {
  let dev: FakeAgent;
  let mac: FakeAgent;
  const progress = { name: 'In progress', kind: 'active' as const };
  const review = { name: 'Review', kind: 'waiting' as const };
  const at = (id: string, folder: string, stage: typeof progress | typeof review, extra: Record<string, unknown> = {}) => ({
    machineId: 'agent-machine-id',
    id,
    name: `${id}-a-name-long-enough-to-need-its-ellipsis`,
    projectPath: `/home/u/workspace/${folder}`,
    command: 'claude',
    createdAt: 1,
    lastActivityAt: Date.now() - 3_600_000,
    status: 'needs-feedback',
    stage: { ...stage, since: 1 },
    ...extra,
  });

  test.beforeAll(async () => {
    dev = await startFakeAgent([
      at('acme-notes-2', 'acme/acme-notes', progress),
      at('foo-12', 'foo', progress, { status: 'working' }),
      at('storefront-4', 'acme/storefront', review, { status: 'working', parentId: 'foo-12' }),
      at('storefront-3', 'acme/storefront', review),
      at('solo-1', 'acme/solo', review, { status: 'working', waitingOn: 'parent' }),
    ]);
    mac = await startFakeAgent([at('billing-api-1', 'acme/billing-api', progress)]);
    dev.stages = mac.stages = [progress, review];
  });
  test.afterAll(async () => {
    await dev.close();
    await mac.close();
  });

  for (const { width, grouped } of [
    { width: 1280, grouped: false },
    { width: 1000, grouped: false },
    { width: 1000, grouped: true },
  ]) {
    test(`fit at ${width}px${grouped ? ', grouped by project' : ''}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      const defaultPath = '/home/u/workspace';
      await page.addInitScript(
        ({ entries, grouped }) => {
          localStorage.setItem('tarfa.machines', JSON.stringify(entries));
          localStorage.setItem('tarfa.stagesView', '1');
          if (grouped) localStorage.setItem('tarfa.groupByProject', '1');
        },
        {
          grouped,
          entries: [
            await machineEntry(dev, { id: 'dev', name: 'dev', defaultPath }),
            await machineEntry(mac, { id: 'mac', name: 'macbook', defaultPath }),
          ],
        },
      );
      await page.goto('/');
      await page.getByRole('button', { name: 'Show 1 child workspace' }).click();
      await expect(page.locator('.row')).toHaveCount(6);
      await expect(page.locator('section.project')).toHaveCount(grouped ? 5 : 0);

      const cut = (selector: string) =>
        page.evaluate(
          (sel) => [...document.querySelectorAll(sel)].filter((el) => el.scrollWidth > el.clientWidth).map((el) => el.textContent),
          selector,
        );
      expect(await cut('.row .path-line')).toEqual([]);
      expect(await cut('.row .id-folder')).toEqual([]);
      if (width >= 1024) expect(await cut('.row .path')).toEqual([]);
      const rows = await page.evaluate(() =>
        [...document.querySelectorAll('.row')]
          .filter((row) => row.querySelector('.path'))
          .map((row) => {
            const box = (sel: string) => row.querySelector(sel)!.getBoundingClientRect();
            const [path, badge, id] = [box('.path'), box('.badge'), box('.workspace-id')];
            return {
              badge: row.querySelector('.badge')!.textContent,
              folderWidth: path.width,
              sharesLine: badge.top < path.bottom && path.top < badge.bottom,
              pillsBelow: id.top >= path.bottom && id.top >= badge.bottom,
            };
          }),
      );
      expect(rows).toHaveLength(grouped ? 1 : 6);
      for (const row of rows) {
        expect(row.folderWidth, row.badge!).toBeGreaterThanOrEqual(56);
        expect(row.pillsBelow, row.badge!).toBe(true);
        // At 240px only the short badge leaves the folder enough room beside a row's button.
        if (row.badge === 'Working' || (width >= 1024 && row.badge === 'Needs you')) {
          expect(row.sharesLine, row.badge!).toBe(true);
        }
      }
      // Only the child filed under its orchestrator's stage names its own.
      await expect(page.locator('.row .stage')).toHaveText(['Review']);
    });
  }
});
