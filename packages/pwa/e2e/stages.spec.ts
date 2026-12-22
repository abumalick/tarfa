import { test, expect, type Page } from '@playwright/test';
import { DEFAULT_WORKSPACES, seedMachine, startFakeAgent, type FakeAgent } from './fake-agent';
import { openWorkspaceMenu } from './drawer';

// The stages view is a setting, off by default.
const stagesOn = (page: Page) => page.addInitScript(() => localStorage.setItem('tarfa.stagesView', '1'));

const STAGES = [
  { name: 'In progress', kind: 'active' as const },
  { name: 'In review', kind: 'waiting' as const },
  { name: 'Done', kind: 'done' as const },
];

test.describe('against an agent with stages', () => {
  let agent: FakeAgent;
  test.beforeAll(async () => {
    const [demo, other] = DEFAULT_WORKSPACES.map((w) => ({ ...w }));
    agent = await startFakeAgent([
      { ...demo!, stage: { name: 'In review', kind: 'waiting', since: 1 } },
      { ...other!, stage: { name: 'In progress', kind: 'active', since: 1 } },
    ]);
    agent.stages = STAGES;
  });
  test.afterAll(async () => {
    await agent.close();
  });

  // The phone path: the picker sits in the ☰ drawer. Each stage has its own heading, the active
  // ones first; a row needing you sits under its stage like any other, and moves with a pick.
  test('a row sits under its stage heading, and moves with a pick from the menu', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await stagesOn(page);
    await seedMachine(page, agent);
    await page.goto('/');

    await expect(page.locator('.stage-toggle')).toHaveText([/In progress\s*1/, /In review\s*1/]);
    await expect(page.getByRole('group', { name: /^needs you/i })).toHaveCount(0);
    await expect(page.locator('.row .name')).toHaveText(['other', 'demo']);

    await page.getByText('demo', { exact: true }).click();
    await expect(page.locator('.xterm-rows').filter({ hasText: 'TARFA_READY' })).toBeVisible();
    await openWorkspaceMenu(page);
    await page.getByRole('button', { name: 'Activity: Needs you' }).click();
    await expect(page.getByRole('option')).toHaveText([/Needs you/, /Waiting/, /Working/, /Parked/]);
    await page.getByRole('button', { name: 'Close status menu' }).click();
    await page.getByRole('button', { name: 'Stage: In review' }).click();
    await expect(page.getByRole('option')).toHaveText([/In progress/, /In review/, /Done/]);
    await page.getByRole('option', { name: /done/i }).click();

    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Back' }).click();

    const line = page.getByRole('button', { name: 'Done — ready to close · 1' });
    await expect(line).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('.row .name')).toHaveText(['demo', 'other']);
    await line.click();
    await expect(page.locator('.row .name')).toHaveText(['other']);
    expect(agent.received).toContainEqual({ type: 'setStage', workspaceId: 'perch-demo', stage: 'Done' });
  });
});

// Next stops on in-progress rows only, though To do is an active stage too and its row needs you.
test.describe('Next with stages', () => {
  let agent: FakeAgent;
  test.beforeAll(async () => {
    const [demo, other] = DEFAULT_WORKSPACES.map((w) => ({ ...w, status: 'needs-feedback' as const }));
    const progress = { name: 'In progress', kind: 'active' as const, since: 1 };
    agent = await startFakeAgent([
      { ...demo!, stage: progress },
      { ...other!, stage: { name: 'To do', kind: 'active', since: 1 } },
      { ...other!, id: 'perch-third', name: 'third', stage: progress },
    ]);
    agent.stages = [{ name: 'To do', kind: 'active' }, ...STAGES];
  });
  test.afterAll(async () => {
    await agent.close();
  });

  test('passes over a To do row', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await stagesOn(page);
    await seedMachine(page, agent);
    await page.goto('/');
    await page.getByText('demo', { exact: true }).click();
    for (const name of ['third', 'demo']) {
      await openWorkspaceMenu(page);
      await page.getByRole('button', { name: 'Next workspace' }).click();
      await expect(page.getByTestId('header-name')).toHaveText(name);
    }
  });
});

// Done rows sit at the top, above whatever needs you, each with its own ✕ that closes it
// without opening it. Rows under other stages have no ✕.
test.describe('the done section', () => {
  let agent: FakeAgent;
  test.beforeAll(async () => {
    const [demo, other] = DEFAULT_WORKSPACES.map((w) => ({ ...w }));
    agent = await startFakeAgent([
      { ...demo!, status: 'needs-feedback', stage: { name: 'In progress', kind: 'active', since: 1 } },
      { ...other!, status: 'needs-feedback', stage: { name: 'Done', kind: 'done', since: 1 } },
    ]);
    agent.stages = STAGES;
  });
  test.afterAll(async () => {
    await agent.close();
  });

  test('lists done rows first, and a row ✕ closes it without opening it', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await stagesOn(page);
    await seedMachine(page, agent);
    await page.goto('/');

    await expect(page.locator('.stage-toggle')).toHaveText([/Done — ready to close\s*1/, /In progress\s*1/]);
    await expect(page.locator('.row .name')).toHaveText(['other', 'demo']);
    await expect(page.getByRole('button', { name: /^Close / })).toHaveCount(1);

    await page.getByRole('button', { name: 'Close other' }).click();
    await expect(page.locator('.row .name')).toHaveText(['demo']);
    await expect(page.locator('.stage-toggle')).toHaveText([/In progress\s*1/]);
    await expect(page.locator('.xterm-rows')).toHaveCount(0);
    expect(agent.received).toContainEqual({ type: 'close', workspaceId: 'perch-other' });
    expect(agent.received.some((m) => (m as { type?: string }).type === 'attach')).toBe(false);
  });
});

// A row under a waiting stage has a ▶ that moves it back to In progress, without opening it.
test.describe('the ▶ back to In progress', () => {
  let agent: FakeAgent;
  test.beforeAll(async () => {
    const [demo, other] = DEFAULT_WORKSPACES.map((w) => ({ ...w }));
    agent = await startFakeAgent([
      { ...demo!, stage: { name: 'In review', kind: 'waiting', since: 1 } },
      { ...other!, stage: { name: 'In progress', kind: 'active', since: 1 } },
    ]);
    agent.stages = STAGES;
  });
  test.afterAll(async () => {
    await agent.close();
  });

  test('moves a review row to In progress in one tap', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await stagesOn(page);
    await seedMachine(page, agent);
    await page.goto('/');

    await expect(page.locator('.stage-toggle')).toHaveText([/In progress\s*1/, /In review\s*1/]);
    await expect(page.getByRole('button', { name: /^Move / })).toHaveCount(1);
    await page.getByRole('button', { name: 'Move demo to In progress' }).click();
    await expect(page.locator('.stage-toggle')).toHaveText([/In progress\s*2/]);
    await expect(page.getByRole('button', { name: /^Move / })).toHaveCount(0);
    await expect(page.locator('.row').filter({ hasText: 'demo' }).locator('.badge')).toHaveText('Needs you');
    await expect(page.locator('.xterm-rows')).toHaveCount(0);
    expect(agent.received).toContainEqual({ type: 'setStage', workspaceId: 'perch-demo', stage: 'In progress' });
    expect(agent.received.some((m) => (m as { type?: string }).type === 'attach')).toBe(false);
  });
});

// An agent up to 0.1.18 keeps a turn that ended on a waiting stage `working`, with `waiting`.
test.describe('a turn an older agent holds on a waiting stage', () => {
  let agent: FakeAgent;
  test.beforeAll(async () => {
    const [demo, other] = DEFAULT_WORKSPACES.map((w) => ({ ...w }));
    agent = await startFakeAgent([
      { ...demo!, status: 'working', waiting: true, stage: { name: 'In review', kind: 'waiting', since: 1 } },
      other!,
    ]);
    agent.stages = STAGES;
  });
  test.afterAll(async () => {
    await agent.close();
  });

  test('reads Waiting, under its stage', async ({ page }) => {
    await stagesOn(page);
    await seedMachine(page, agent);
    await page.goto('/');

    await expect(page.getByRole('button', { name: 'No stage · 1' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'In review · 1' })).toBeVisible();
    await expect(page.locator('.row .name')).toHaveText(['other', 'demo']);
    const demo = page.locator('.row').filter({ hasText: 'demo' });
    await expect(demo.locator('.badge')).toHaveText('Waiting');
  });
});

// A turn that ended with work still running in the background stays `working` with `turnEnded`.
test.describe('a turn that ended on pending work', () => {
  let agent: FakeAgent;
  test.beforeAll(async () => {
    const [demo, other] = DEFAULT_WORKSPACES.map((w) => ({ ...w }));
    agent = await startFakeAgent([
      { ...demo!, status: 'working', turnEnded: true },
      // Pinned, so it would lead the working rows: the Waiting row still sits above it.
      { ...other!, status: 'working', urgent: true },
    ]);
  });
  test.afterAll(async () => {
    await agent.close();
  });

  test('reads Waiting, above a row that is working', async ({ page }) => {
    await seedMachine(page, agent);
    await page.goto('/');
    await expect(page.locator('.row .name')).toHaveText(['demo', 'other']);

    const badge = (name: string) => page.locator('.row').filter({ hasText: name }).locator('.badge');
    await expect(badge('demo')).toHaveText('Waiting');
    await expect(badge('other')).toHaveText('Working');
    // Its own colour, so it stands out from the working rows.
    await expect(badge('demo')).toHaveAttribute('data-status', 'waiting');
    await expect(page.locator('.row').filter({ hasText: 'demo' })).toHaveAttribute('data-status', 'waiting');
    const colour = (name: string) => badge(name).evaluate((el) => getComputedStyle(el).color);
    expect(await colour('demo')).not.toBe(await colour('other'));
  });

  test('the activity menu offers Waiting, checks it on a Waiting row, and sets it on another', async ({ page }) => {
    await seedMachine(page, agent);
    await page.goto('/');
    const badge = (name: string) => page.locator('.row').filter({ hasText: name }).locator('.badge');

    await page.locator('.row').filter({ hasText: 'demo' }).click();
    await page.getByRole('button', { name: 'Activity: Waiting' }).click();
    await expect(page.getByRole('option', { name: /waiting/i })).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('option', { name: /working/i }).click();
    await expect(badge('demo')).toHaveText('Working');

    await page.locator('.row').filter({ hasText: 'other' }).click();
    await page.getByRole('button', { name: 'Activity: Working' }).click();
    await page.getByRole('option', { name: /waiting/i }).click();
    await expect(badge('other')).toHaveText('Waiting');
  });
});

// The two pills sit side by side in the terminal header on a wide screen: same box, same text line.
test.describe('the stage and activity pills', () => {
  let agent: FakeAgent;
  test.beforeAll(async () => {
    const [demo, other] = DEFAULT_WORKSPACES.map((w) => ({ ...w }));
    const long = 'A stage name far too long to fit in its pill';
    agent = await startFakeAgent([{ ...demo!, stage: { name: long, kind: 'active', since: 1 } }, other!]);
    agent.stages = [{ name: long, kind: 'active' }, ...STAGES];
  });
  test.afterAll(async () => {
    await agent.close();
  });

  test('line up their text, and a long stage name is cut, not wrapped', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 700 });
    await stagesOn(page);
    await seedMachine(page, agent);
    await page.goto('/');
    await page.getByText('demo', { exact: true }).click();
    const box = (name: RegExp) =>
      page.getByRole('button', { name }).evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const text = range.getBoundingClientRect();
        const pill = el.getBoundingClientRect();
        return { top: pill.top, height: pill.height, width: pill.width, textMiddle: text.top + text.height / 2, textHeight: text.height };
      });
    const stage = await box(/^stage:/i);
    const activity = await box(/^activity:/i);
    expect(stage.top).toBe(activity.top);
    expect(stage.height).toBe(activity.height);
    expect(stage.textMiddle).toBe(activity.textMiddle);
    expect(stage.textHeight).toBe(activity.textHeight);
    expect(stage.width).toBeLessThanOrEqual(12 * 16 + 1);
  });
});

test.describe('against an agent without stages', () => {
  let agent: FakeAgent;
  test.beforeAll(async () => {
    agent = await startFakeAgent();
  });
  test.afterAll(async () => {
    await agent.close();
  });

  test('shows only the activity picker', async ({ page }) => {
    await stagesOn(page);
    await seedMachine(page, agent);
    await page.goto('/');
    await page.getByText('demo', { exact: true }).click();
    await expect(page.locator('.xterm-rows').filter({ hasText: 'TARFA_READY' })).toBeVisible();
    await page.getByRole('button', { name: 'Activity: Needs you' }).click();
    await expect(page.getByRole('option')).toHaveCount(4);
    await expect(page.getByRole('button', { name: /^stage:/i })).toHaveCount(0);
  });
});

test.describe('with the stages setting off', () => {
  let agent: FakeAgent;
  test.beforeAll(async () => {
    const [demo, other] = DEFAULT_WORKSPACES.map((w) => ({ ...w }));
    agent = await startFakeAgent([{ ...demo!, stage: { name: 'In review', kind: 'waiting', since: 1 } }, other!]);
    agent.stages = STAGES;
  });
  test.afterAll(async () => {
    await agent.close();
  });

  test('keeps the list and shows only the activity picker against an agent with stages', async ({ page }) => {
    await seedMachine(page, agent);
    await page.goto('/');
    await expect(page.locator('.row .name')).toHaveText(['demo', 'other']);
    await expect(page.getByRole('group', { name: /^needs you/i })).toHaveCount(0);
    await expect(page.locator('.stage')).toHaveCount(0);
    await page.getByText('demo', { exact: true }).click();
    await expect(page.locator('.xterm-rows').filter({ hasText: 'TARFA_READY' })).toBeVisible();
    await page.getByRole('button', { name: 'Activity: Needs you' }).click();
    await expect(page.getByRole('option')).toHaveCount(4);
    await expect(page.getByRole('button', { name: /^stage:/i })).toHaveCount(0);
  });
});
