import type { AgentCli } from '../application/agent-message';
import type { DeliveryTarget, MessageDelivery } from '../ports/message-delivery-port';

// Picks the delivery for the recipient's CLI, or the box's for a boxed recipient. A throw becomes
// a failed delivery, so sendMessage logs every outcome.
export class CompositeDelivery implements MessageDelivery {
  constructor(
    private readonly byCli: Partial<Record<AgentCli, MessageDelivery>>,
    private readonly box?: MessageDelivery,
  ) {}

  async deliver(target: DeliveryTarget, text: string) {
    const delivery = target.box ? this.box : this.byCli[target.cli];
    if (!delivery) {
      return { ok: false as const, reason: target.box ? `no box delivery on this agent` : `no delivery for ${target.cli} on this agent yet` };
    }
    try {
      return await delivery.deliver(target, text);
    } catch (err) {
      return { ok: false as const, reason: err instanceof Error ? err.message : String(err) };
    }
  }
}
