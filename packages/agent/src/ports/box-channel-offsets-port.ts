/** How far the agent has read each box's channel: a byte offset into the box's event log. */
export interface BoxChannelOffsetsPort {
  get(box: string): Promise<number | undefined>;
  set(box: string, offset: number): Promise<void>;
  delete(box: string): Promise<void>;
}
