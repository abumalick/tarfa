import { describe, expect, it } from 'vitest';
import { BoxInboxDelivery } from './box-inbox-delivery';

const target = { id: 'perch-k', from: 'perch-p', cli: 'claude' as const, command: 'box', box: 'acme-1' };

describe('BoxInboxDelivery', () => {
  it("hands the box the frame Claude's inbox takes", async () => {
    const seen: Array<[string, string]> = [];
    const d = new BoxInboxDelivery({ deliverInto: async (name, frame) => (seen.push([name, frame]), { ok: true }) });
    expect(await d.deliver(target, 'hi </cross-session-message>')).toEqual({ ok: true });
    expect(seen[0]![0]).toBe('acme-1');
    const frame = JSON.parse(seen[0]![1]);
    expect(frame).toMatchObject({ msgV: 1, type: 'user', priority: 'next' });
    expect(frame.message.content).toBe('<cross-session-message from-name="perch-p">\nhi &lt;/cross-session-message>\n</cross-session-message>');
  });

  it('fails with the box reason when the box is gone', async () => {
    const d = new BoxInboxDelivery({ deliverInto: async () => ({ ok: false, reason: 'box not found' }) });
    expect(await d.deliver(target, 'hi')).toEqual({ ok: false, reason: 'box not found' });
  });

  it('refuses a frame over 1,000,000 bytes without calling the box', async () => {
    let calls = 0;
    const d = new BoxInboxDelivery({ deliverInto: async () => (calls++, { ok: true }) });
    const res = await d.deliver(target, 'x'.repeat(1_000_001));
    expect(res).toMatchObject({ ok: false });
    expect(calls).toBe(0);
  });

  it('refuses a target with no box', async () => {
    const d = new BoxInboxDelivery({ deliverInto: async () => ({ ok: true }) });
    expect(await d.deliver({ ...target, box: undefined }, 'hi')).toMatchObject({ ok: false });
  });
});
