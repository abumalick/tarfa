import { test, expect, type Page } from '@playwright/test';
import { openWorkspaceMenu } from './drawer';
import { DEFAULT_WORKSPACES, seedMachine, startFakeAgent, type FakeAgent } from './fake-agent';

let agent: FakeAgent;

test.beforeEach(async () => {
  agent = await startFakeAgent(DEFAULT_WORKSPACES.map((w) => ({ ...w, command: 'claude' })));
  agent.voiceCall = true;
});
test.afterEach(async () => {
  await agent.close();
});

test.use({ viewport: { width: 320, height: 640 } });

// A microphone humming at a steady level, and a speaker that counts what it is given to play.
async function fakeSound(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { routes?: string[]; opened: string[] };
    w.opened = [];
    const mediaDevices = {
      enumerateDevices: async () => (w.routes ?? []).map((label) => ({ kind: 'audioinput', label, deviceId: `id:${label}` })),
      getUserMedia: async (c: { audio: { deviceId?: { exact: string } } }) => {
        w.opened.push(c.audio.deviceId?.exact ?? 'default');
        return { getTracks: () => [{ stop() {} }] };
      },
    };
    Object.defineProperty(navigator, 'mediaDevices', { value: mediaDevices, configurable: true });
    const played: number[] = [];
    (window as unknown as { played: number[] }).played = played;
    class FakeContext {
      sampleRate = 16000;
      state = 'running';
      currentTime = 0;
      destination = {};
      timer: ReturnType<typeof setInterval> | undefined;
      async resume() {}
      async close() {
        clearInterval(this.timer);
      }
      createMediaStreamSource() {
        return { connect() {}, disconnect() {} };
      }
      createScriptProcessor() {
        const node = { onaudioprocess: null as ((e: unknown) => void) | null, connect() {}, disconnect() {} };
        this.timer = setInterval(() => node.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(160).fill(0.5) } }), 20);
        return node;
      }
      createBuffer(_channels: number, length: number, rate: number) {
        return { duration: length / rate, copyToChannel: (s: Float32Array) => void played.push(s.length) };
      }
      createBufferSource() {
        return { buffer: null, connect() {}, start() {} };
      }
    }
    (window as unknown as { AudioContext: unknown }).AudioContext = FakeContext;
  });
}

async function openDemo(page: Page) {
  await fakeSound(page);
  await seedMachine(page, agent);
  await page.goto('/');
  await page.getByText('demo', { exact: true }).click();
  await expect(page.locator('.xterm-rows').filter({ hasText: 'TARFA_READY' })).toBeVisible();
}

const bar = (page: Page) => page.getByRole('toolbar', { name: 'Terminal keys' });
const button = (page: Page) => bar(page).getByRole('button', { name: 'Call Claude' });
const controls = (page: Page) => page.getByRole('region', { name: 'Voice call with Claude' });
const sent = (type: string) => agent.received.filter((m) => m.type === type);

test('calls Claude, carries both voices, mutes and hangs up', async ({ page }) => {
  await openDemo(page);
  await page.screenshot({ path: test.info().outputPath('bar.png') });
  await button(page).click();
  await expect(controls(page).getByRole('timer')).toHaveText(/0:0\d/);
  expect(sent('callStart')).toEqual([expect.objectContaining({ workspaceId: 'perch-demo' })]);
  await expect.poll(() => sent('callAudio').length).toBeGreaterThan(2);
  await expect.poll(() => sent('callAck').length).toBe(1);
  expect(await page.evaluate(() => (window as unknown as { played: number[] }).played)).toEqual([960]);
  await expect(button(page)).toBeDisabled();
  await expect(bar(page).getByRole('button', { name: /dictat/i })).toBeDisabled();

  const box = (await controls(page).boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(320);

  await controls(page).getByRole('button', { name: 'Mute the microphone' }).click();
  await expect(controls(page)).toContainText('Muted');
  await expect(controls(page).locator('.mic.off')).toBeVisible();
  const term = (await page.locator('.term').boundingBox())!;
  const pill = (await controls(page).boundingBox())!;
  expect(pill.y + pill.height).toBeLessThanOrEqual(term.y + term.height);
  expect(pill.x).toBeGreaterThan(term.x + 40);
  await page.screenshot({ path: test.info().outputPath('call.png') });
  await expect.poll(() => /^A+=*$/.test(String(sent('callAudio').at(-1)!.data))).toBe(true);

  await controls(page).getByRole('button', { name: 'Hang up' }).click();
  await expect(controls(page)).toHaveCount(0);
  await expect.poll(() => sent('callEnd').length).toBe(1);
  await expect(button(page)).toBeEnabled();
});

test('starts on the loudspeaker of a phone that also has an earpiece, and switches', async ({ page }) => {
  await page.addInitScript(() => void Object.assign(window, { routes: ['Default', 'Speakerphone', 'Headset earpiece'] }));
  await openDemo(page);
  await button(page).click();
  const speaker = controls(page).getByRole('button', { name: 'Loudspeaker' });
  await expect(speaker).toHaveAttribute('aria-pressed', 'true');
  await speaker.click();
  await expect(speaker).toHaveAttribute('aria-pressed', 'false');
  expect(await page.evaluate(() => (window as unknown as { opened: string[] }).opened)).toEqual(['default', 'id:Speakerphone', 'id:Headset earpiece']);
  await controls(page).getByRole('button', { name: 'Mute the microphone' }).click();
  const box = (await controls(page).boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(320);
  await page.screenshot({ path: test.info().outputPath('speaker.png') });
});

test('keeps the call and its controls while a file is open', async ({ page }) => {
  await openDemo(page);
  await button(page).click();
  await expect(controls(page).getByRole('timer')).toBeVisible();
  await openWorkspaceMenu(page);
  await page.getByRole('button', { name: /files/i }).click();
  await page.getByRole('button', { name: /README\.md/ }).click();
  await expect(page.getByText(/contents of .*README\.md/)).toBeVisible();
  await expect(controls(page).getByRole('button', { name: 'Hang up' })).toBeInViewport();
  await page.screenshot({ path: test.info().outputPath('call-file.png') });
  for (let i = 0; i < 2; i++) await page.getByRole('button', { name: /back/i }).click();
  await expect(page.locator('.xterm-rows')).toBeVisible();
  await expect(controls(page)).toHaveCount(1);
  expect(sent('callEnd')).toEqual([]);
});

test('leaving the workspace hangs up', async ({ page }) => {
  await openDemo(page);
  await button(page).click();
  await expect(controls(page).getByRole('timer')).toBeVisible();
  await page.getByRole('button', { name: 'Back' }).click();
  await expect.poll(() => sent('callEnd').length).toBe(1);
});

test('says why Claude could not be called', async ({ page }) => {
  agent.callError = 'Answer Claude’s question first, then call';
  await openDemo(page);
  await button(page).click();
  await expect(page.getByText('Answer Claude’s question first, then call')).toBeVisible();
  await expect(controls(page)).toHaveCount(0);
});

test('offers no call where the machine is not set up for it', async ({ page }) => {
  agent.voiceCall = false;
  await openDemo(page);
  await expect(bar(page).getByRole('button', { name: 'Cursor pad' })).toBeVisible();
  await expect(button(page)).toHaveCount(0);
});
