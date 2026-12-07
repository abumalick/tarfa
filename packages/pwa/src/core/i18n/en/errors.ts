export const errors = {
  media: {
    forbidden: "Couldn't load this file: the agent may not read it.",
    'not-found': "Couldn't load this file: it was not found.",
    error: "Couldn't load this file: the agent could not read it.",
  },
  mediaFailed: "Couldn't load this file.",
  fileTooLarge: (maxMb: number) => `File is too large to attach (${maxMb} MB max)`,
  // Agent refusals, worded by their error code.
  agent: {
    'park-boxed': 'A boxed workspace keeps running in its box: close it instead of parking it.',
    'boxes-unavailable': "This machine's boxes can't be reached: is its box VM running?",
    'boxes-need-title-lock': 'Boxed workspaces need tmux 3.5 or later on this machine.',
    'not-restorable': "Can't park yet: Tarfa hasn't seen a Claude session for this workspace. Send it a message first, then park.",
    'box-missing': "This parked workspace names no box to re-open.",
  },
};
