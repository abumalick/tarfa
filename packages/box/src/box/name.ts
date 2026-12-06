const BOX_NAME = /^[a-z][a-z0-9-]{0,30}$/;

export function parseBoxName(s: string): string {
  if (!BOX_NAME.test(s)) throw new Error(`invalid box name: ${JSON.stringify(s)}`);
  return s;
}
