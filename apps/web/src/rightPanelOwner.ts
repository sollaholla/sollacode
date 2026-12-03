import type { ScopedThreadRef } from "@t3tools/contracts";
import { createContext, useContext } from "react";

/**
 * The thread whose right panel is on screen, when that is not the thread a
 * component belongs to.
 *
 * A side chat renders inside its parent's right panel and has no panel of its
 * own. A file opened against the side chat's ref lands in panel state nobody
 * draws, so the tap looks dead. The embedded side chat provides its parent's
 * ref here and file opens follow it. Side chats share their parent's project
 * and worktree, so a workspace-relative path means the same file in both.
 */
export const RightPanelOwnerContext = createContext<ScopedThreadRef | null>(null);

/** The ref whose panel should show a file opened from `threadRef`'s content. */
export function useRightPanelOwnerRef<Ref extends ScopedThreadRef | undefined | null>(
  threadRef: Ref,
): Ref | ScopedThreadRef {
  const owner = useContext(RightPanelOwnerContext);
  return threadRef && owner ? owner : threadRef;
}
