import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { seedMachine, startFakeAgent } from './fake-agent';

test('close() waits for an enrolment still being written before it removes the folder', async ({ page }) => {
  const agent = await startFakeAgent();
  const lock = join(agent.home, 'devices.json.lock');
  await seedMachine(page, agent);
  // The roster's own lock, held as another process would: the enrolment that follows the spent
  // pairing code waits on it.
  await writeFile(lock, '');
  await page.goto('/');
  await expect.poll(() => readFile(join(agent.home, 'pairing.json'), 'utf8')).toContain('usedAt');

  const closed = agent.close();
  await page.waitForTimeout(300);
  expect(existsSync(agent.home)).toBe(true);

  await rm(lock);
  await closed;
  expect(existsSync(agent.home)).toBe(false);
});
