const VIBE_BOARD_ACTIONS = ["new-request", "settings"] as const;

/** A panel a link can ask a Vibe board to open: the New request composer or Models & settings. */
export type VibeBoardAction = (typeof VIBE_BOARD_ACTIONS)[number];

export interface VibeBoardSearch {
  readonly action?: VibeBoardAction;
}

/** Search validator for the board route. Anything but a known action is dropped. */
export function parseVibeBoardSearch(search: Record<string, unknown>): VibeBoardSearch {
  const action = VIBE_BOARD_ACTIONS.find((known) => known === search.action);
  return action ? { action } : {};
}
