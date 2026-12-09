import type { AgentCli } from '../application/agent-message.js';

export interface DeliveryTarget {
  id: string;
  // The sender's workspace id.
  from: string;
  cli: AgentCli;
  command: string;
  // The box the recipient's Claude Code runs in, when it does.
  box?: string;
  // The recipient's Codex app-server thread, when one is recorded.
  codexThread?: string;
}

export interface MessageDelivery {
  deliver(target: DeliveryTarget, text: string): Promise<{ ok: true } | { ok: false; reason: string }>;
}
