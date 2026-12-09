import type { BoxBackend } from '../ports/box-backend-port';
import type { DeliveryTarget, MessageDelivery } from '../ports/message-delivery-port';
import { claudeInboxFrame, MAX_FRAME_BYTES } from './claude-inbox-delivery';

// Hands a message to the Claude Code running in a box: the box's own channel writes the frame
// into the inbox that Claude listens on inside it.
export class BoxInboxDelivery implements MessageDelivery {
  constructor(private readonly boxes: Pick<BoxBackend, 'deliverInto'>) {}

  async deliver(target: DeliveryTarget, text: string) {
    if (!target.box) return { ok: false as const, reason: `${target.id} has no box` };
    const frame = claudeInboxFrame(target.from, text);
    const bytes = Buffer.byteLength(frame, 'utf8');
    if (bytes > MAX_FRAME_BYTES) return { ok: false as const, reason: `message too large for Claude (${bytes} bytes)` };
    return this.boxes.deliverInto(target.box, frame);
  }
}
