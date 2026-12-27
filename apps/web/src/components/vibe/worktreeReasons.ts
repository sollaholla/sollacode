import {
  VIBE_KNOWN_KEPT_WORKTREE_CAUSES,
  type VibeKnownKeptWorktreeCause,
} from "@t3tools/contracts";

export interface KeptWorktreeReason {
  /** The row's short status. */
  readonly label: string;
  readonly why: string;
  /** What to do about it, or what it waits for. */
  readonly next: string;
  /** Whether it goes by itself, needs a person, or can't be told. */
  readonly outcome: "clears" | "needs-you" | "kept" | "unknown";
  /** The server's own explanation adds something to `why`. */
  readonly showDetail: boolean;
}

interface ReasonContext {
  /** The row offers Discard worktree. */
  readonly canDiscard: boolean;
  /** The row has the Keep worktree switch. */
  readonly canStopKeeping: boolean;
  /** The row offers Open item. A cleared ticket is gone from the board. */
  readonly canOpenTicket: boolean;
  readonly chatTitle?: string | undefined;
}

type ReasonText = Omit<KeptWorktreeReason, "next" | "showDetail"> & {
  readonly next: string | ((context: ReasonContext) => string);
  readonly showDetail?: true;
};

const clearOut = (save: string) => (context: ReasonContext) =>
  context.canDiscard
    ? `${save}, then choose Discard worktree.`
    : `${save}, then delete the folder yourself.`;

const REASONS: Record<VibeKnownKeptWorktreeCause, ReasonText> = {
  "keep-worktree": {
    label: "Kept by you",
    why: "Keep worktree is on for this ticket.",
    next: ({ canStopKeeping, canOpenTicket }) =>
      canStopKeeping
        ? "Turn it off to let cleanup remove the folder."
        : canOpenTicket
          ? "To let cleanup remove the folder, open the ticket and turn it off there."
          : "Something else still uses the folder too. Once that ends, you can turn it off here.",
    outcome: "kept",
  },
  "git-flags": {
    label: "Hidden Git settings",
    why: "Git is set to skip some files here (a sparse checkout or hidden index flags), so changes in them could go unnoticed.",
    next: clearOut("Check the files and save what you need"),
    outcome: "needs-you",
    showDetail: true,
  },
  "git-state": {
    label: "Unfinished Git work",
    why: "Git still has submodules, an unfinished merge or rebase, or recovery data here.",
    next: clearOut("Finish or save that work"),
    outcome: "needs-you",
    showDetail: true,
  },
  "git-lock": {
    label: "Locked in Git",
    why: "Git has a lock on this worktree.",
    next: "If no Git command is running in it, unlock it with git worktree unlock. Cleanup then checks it again.",
    outcome: "needs-you",
  },
  "sensitive-files": {
    label: "Private files",
    why: "It has local files such as .env or credentials, which cleanup never deletes.",
    next: clearOut("Copy the ones you need"),
    outcome: "needs-you",
    showDetail: true,
  },
  "unlanded-commits": {
    label: "Unmerged commits",
    why: "It has commits that aren't on the target branch, such as ones added after the ticket landed.",
    next: clearOut("Merge or save the commits you need"),
    outcome: "needs-you",
    showDetail: true,
  },
  "local-changes": {
    label: "Uncommitted changes",
    why: "It has changed or untracked files that were never committed.",
    next: clearOut("Save what you need"),
    outcome: "needs-you",
    showDetail: true,
  },
  "unrecognized-folder": {
    label: "Manual cleanup",
    why: "Git doesn't know this folder as the ticket's worktree, or something else is checked out in it. Cleanup never touches it.",
    next: "Check the folder and delete it yourself if you don't need it.",
    outcome: "needs-you",
  },
  "folder-unavailable": {
    label: "Folder not found",
    why: "The drive or folder that held it isn't available.",
    next: "Reconnect the drive, then refresh.",
    outcome: "needs-you",
  },
  rechecking: {
    label: "Will be checked again",
    why: "It changed or was busy while cleanup looked at it.",
    next: "Nothing to do. Cleanup tries again in a few minutes and removes it if nothing else holds it.",
    outcome: "clears",
  },
  deploy: {
    label: "Waits for a deploy",
    why: "A queued or running deploy still uses it.",
    next: "Nothing to do. When the deploy is done, cleanup removes it if nothing else holds it.",
    outcome: "clears",
  },
  "failed-deploy": {
    label: "Held by a failed deploy",
    why: "A failed deploy is still attached to this ticket, so cleanup leaves the folder alone.",
    next: "When you no longer need this ticket, open it and choose Delete item. Cleanup can then remove the folder.",
    outcome: "needs-you",
  },
  "background-job": {
    label: "Waits for a background job",
    why: "A background check of this ticket still uses it.",
    next: "Nothing to do. When the job ends, cleanup removes it if nothing else holds it.",
    outcome: "clears",
  },
  "helper-chat": {
    label: "Waits for a chat to finish",
    why: "One of the ticket's own chats still uses it.",
    next: "Nothing to do for now. When that chat closes, cleanup removes it if nothing else holds it.",
    outcome: "clears",
  },
  chat: {
    label: "Open in a chat",
    why: "A chat still uses it.",
    next: ({ chatTitle }) =>
      `Answer anything ${chatTitle ? `the chat “${chatTitle}”` : "that chat"} still asks, and archive it when you're done with it. Cleanup can then remove the folder.`,
    outcome: "needs-you",
  },
  "no-merge-record": {
    label: "No merge on record",
    why: "The ticket is finished, but no merge was recorded, so Vibe can't tell whether its work landed.",
    next: clearOut("Check that the work landed and save anything that didn't"),
    outcome: "needs-you",
    showDetail: true,
  },
  unknown: {
    label: "Reason unknown",
    why: "Vibe can't tell why this folder is still here.",
    next: "Refresh to check again. If it stays, look through the folder before you delete it.",
    outcome: "unknown",
    showDetail: true,
  },
};

const isKnownCause = (cause: string): cause is VibeKnownKeptWorktreeCause =>
  (VIBE_KNOWN_KEPT_WORKTREE_CAUSES as readonly string[]).includes(cause);

/** Why a kept worktree is still on disk, in plain words. A cause from a newer server reads as unknown. */
export function keptWorktreeReason(cause: string, context: ReasonContext): KeptWorktreeReason {
  const { next, showDetail = false, ...text } = REASONS[isKnownCause(cause) ? cause : "unknown"];
  return { ...text, showDetail, next: typeof next === "string" ? next : next(context) };
}
