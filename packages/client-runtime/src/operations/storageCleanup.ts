import type { StorageCleanupAskChatsResult } from "@t3tools/contracts";

export const STORAGE_CLEANUP_DESCRIPTION =
  "Start a dedicated cleanup thread on this machine to find and remove unnecessary files, while keeping your login cookies, personal files, and active work.";

export const PROJECT_STORAGE_CLEANUP_LABEL = "Ask project chats to clean up";

export function describeProjectStorageCleanup({
  requested,
  skipped,
  failed,
}: StorageCleanupAskChatsResult) {
  return [
    requested === 0 ? "No chats asked" : `${requested} ${requested === 1 ? "chat" : "chats"} asked`,
    ...(skipped ? [`${skipped} paused or waiting`] : []),
    ...(failed ? [`${failed} couldn't be reached`] : []),
  ].join(" · ");
}
