import { describe, it, expect } from 'vitest';
import { endedRows, MEMORY_CAPS_DOC_URL } from './ended-workspaces';

const row = (id: string, endedAt: number) => ({ id, name: id, projectPath: '/p', endedAt, resumable: true });

describe('endedRows', () => {
  it("merges every machine's list, newest first, each row stamped with its connection id", () => {
    expect(endedRows({ mac: [row('a', 1), row('c', 3)], dev: [row('b', 2)] })).toEqual([
      { ...row('c', 3), machineId: 'mac' },
      { ...row('b', 2), machineId: 'dev' },
      { ...row('a', 1), machineId: 'mac' },
    ]);
  });
});

it('links to the memory caps in the setup guide', () => {
  expect(MEMORY_CAPS_DOC_URL).toBe(
    'https://github.com/abumalick/tarfa/blob/main/docs/SETUP-MACHINE.md#2-keep-one-runaway-job-from-freezing-the-machine',
  );
});
