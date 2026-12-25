export const BOX_NAME_RE = /^[a-z][a-z0-9-]{0,30}$/;

/** A box of this name exists already, made by someone else: whoever hits this must not remove it. */
export class BoxExistsError extends Error {
  constructor(readonly box: string) {
    super(`box ${box} already exists`);
  }
}

export function parseBoxName(s: string): string {
  if (!BOX_NAME_RE.test(s)) throw new Error(`invalid box name: ${JSON.stringify(s)}`);
  return s;
}
