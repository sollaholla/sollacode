import type { ServerOutOfMemoryExit } from "@t3tools/contracts";
import { describeOutOfMemoryExit } from "@t3tools/shared/serverExit";
import type { TimestampFormat } from "@t3tools/contracts/settings";

import { formatChatTimestampTooltip } from "./timestampFormat";

const SHOWN_STORAGE_KEY = "t3code:out-of-memory-notice-shown:v1";

/** Also covers a browser that refuses storage, for as long as the page is open. */
let shownAt: string | null = null;

/**
 * Whether this device has yet to be told about the exit, and marks it told. The
 * server repeats it on every reconnect until its next restart.
 */
export function claimOutOfMemoryNotice(
  exit: ServerOutOfMemoryExit,
  storage: () => Pick<Storage, "getItem" | "setItem"> = () => window.localStorage,
): boolean {
  if (shownAt === exit.at) return false;
  shownAt = exit.at;
  try {
    const store = storage();
    if (store.getItem(SHOWN_STORAGE_KEY) === exit.at) return false;
    store.setItem(SHOWN_STORAGE_KEY, exit.at);
  } catch {
    // Better told twice than never.
  }
  return true;
}

/** Dated, because a device may first connect long after the restart. */
export function outOfMemoryNotice(exit: ServerOutOfMemoryExit, timestampFormat: TimestampFormat) {
  return {
    title: "Solla Code restarted",
    description: `${describeOutOfMemoryExit(exit)} It stopped at ${formatChatTimestampTooltip(exit.at, timestampFormat)}, and work that was running then was interrupted.`,
  };
}
