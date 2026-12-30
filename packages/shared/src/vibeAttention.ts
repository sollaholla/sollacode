import type { VibeAttention, VibeItem } from "@t3tools/contracts";

import { containsInlineSensitiveText } from "./sensitiveTextRedaction.ts";
import {
  isVibeMergeBlockedByLocalChanges,
  isVibeReleaseRetestPause,
  VIBE_COMPUTER_BUSY_PREFIX,
  VIBE_MERGE_CANCELLED_PREFIX,
  VIBE_MODEL_ROLE_LABELS,
  vibeItemHoldVetoed,
} from "./vibe.ts";

/** The one thing in the ticket's details that answers a pause. */
export type VibeAttentionAction =
  /** Retry, whatever it is called for this pause: Retry now, Retry merge or Retry deploy. */
  | "retry"
  | "open-chat"
  /** Pick another model or account for one of the ticket's roles. */
  | "choose-model"
  /** Put the role that ran out of usage on another model or account, which resumes the ticket. */
  | "switch-model"
  /** Stash the target checkout's own changes, then retry the merge. */
  | "stash-retry"
  | "requeue"
  | "accept"
  /** Record what the owner saw for each `[owner]` criterion. */
  | "attest"
  | "inspect-changes"
  | "undo-group"
  | "release-history"
  /** The answer sits in another part of the details, such as a hold decision. */
  | "none";

export interface VibeAttentionGuide {
  /** One plain sentence that says what the person has to do. Never holds an id, commit or path. */
  readonly sentence: string;
  readonly action: VibeAttentionAction;
  /** The chat to open, where it is not the ticket's usual one. */
  readonly chat?: "reviewer";
  /** False when a plain Retry would only bring the ticket back to the same pause. */
  readonly retryHelps: boolean;
}

/** What a toast or a push knows about a pause. A card and the details know the ticket as well. */
export type VibeAttentionInput = Pick<VibeAttention, "kind" | "message"> &
  Partial<Pick<VibeAttention, "stoppedBy" | "reviewerEditPause" | "ask">>;

export type VibeAttentionItem = Pick<VibeItem, "deployRecovery" | "mergeResolution" | "usagePause">;

/** Marks an answer other than Retry after which Retry is still the next step. */
const RETRY_HELPS = true;

const guide = (
  sentence: string,
  action: VibeAttentionAction,
  retryHelps = action === "retry",
): VibeAttentionGuide => ({ sentence, action, retryHelps });

/** Opens the note of a pause for checks the Builder recorded as blocked. */
export const VIBE_BLOCKED_CHECK_PREFIX = "Inspection blocked.";
export const VIBE_ATTENTION_ASK_MAX_LENGTH = 120;

/** Check ids, commits, addresses, paths, links, code, and a second line or sentence. */
const NOT_PLAIN_PATTERN =
  /[\p{Cc}\p{Cf}`<>{}@/\\]|\bC\d{1,3}\b|\b(?=[a-f]*\d)[\da-f]{7,}\b|\b\d{1,3}(?:\.\d{1,3}){3}\b|[.!?]\s+\S/iu;

/** The Builder's own sentence, or null when it reads like a technical note. */
function plainAsk(ask: string | undefined): string | null {
  const text = ask?.trim() ?? "";
  if (!text.includes(" ") || text.length > VIBE_ATTENTION_ASK_MAX_LENGTH) return null;
  if (NOT_PLAIN_PATTERN.test(text) || containsInlineSensitiveText(text)) return null;
  return /[.!?]$/u.test(text) ? text : `${text}.`;
}

/** Opens the note of a ticket whose wait passed its latest time. `target` is "the Test results chat". */
export const vibeWaitExpiredLead = (waited: string, target: string) =>
  `This ticket waited ${waited} for ${target}, and nothing came.`;

/** Opens the note of a ticket whose awaited chat can no longer write. */
export const vibeWaitChatGoneLead = (target: string, gone: "archived" | "deleted") =>
  `This ticket was waiting for ${target}, but that chat was ${gone}, so no answer can come from it.`;

const WAIT_EXPIRED_PATTERN =
  /^This ticket waited (\d+ (?:hours?|days)) for (.+?), and nothing came\./u;
const WAIT_CHAT_GONE_PATTERN =
  /^This ticket was waiting for (.+?), but that chat was (archived|deleted)\b/u;
const WAIT_TARGET_MAX_LENGTH = 60;

/** What a ticket waited for, or null when its name is too long or technical for a card. */
const plainWaitTarget = (target: string): string | null =>
  target.length > WAIT_TARGET_MAX_LENGTH ||
  NOT_PLAIN_PATTERN.test(target) ||
  containsInlineSensitiveText(target)
    ? null
    : target;

/** A wait that nothing ended, or null for any other stop. */
function describeBrokenWait(message: string): VibeAttentionGuide | null {
  const [, waited, awaited] = WAIT_EXPIRED_PATTERN.exec(message) ?? [];
  if (waited && awaited) {
    const target = plainWaitTarget(awaited);
    return guide(
      target
        ? `This ticket waited ${waited} for ${target} and nothing came, so check on it, then retry.`
        : `This ticket waited ${waited} and nothing came, so check what it waited for, then retry.`,
      "retry",
    );
  }
  const [, chat, gone] = WAIT_CHAT_GONE_PATTERN.exec(message) ?? [];
  if (!chat || !gone) return null;
  const target = plainWaitTarget(chat) ?? "the chat";
  return guide(
    `${target.charAt(0).toUpperCase()}${target.slice(1)} this ticket waited for was ${gone}, so get the answer another way, then retry.`,
    "retry",
  );
}

const ROLE_PATTERN = /\b(merge agent|release agent|reviewer|advisor|builder)\b/iu;

/** The role a message is about: the first one it names. */
function roleIn(message: string): "Merge Agent" | "Reviewer" | "Advisor" | "Builder" | null {
  switch (ROLE_PATTERN.exec(message)?.[1]?.toLowerCase()) {
    case "merge agent":
    case "release agent":
      return "Merge Agent";
    case "reviewer":
      return "Reviewer";
    case "advisor":
      return "Advisor";
    case "builder":
      return "Builder";
    default:
      return null;
  }
}

const SIGN_IN_PATTERN =
  /\b(?:sign in|log ?in|logged out|authenticat\w*|unauthori[sz]ed|invalid api key)\b/iu;
const RESTART_PATTERN = /^Solla restarted while\b/u;
const ARCHIVE_PATTERN = /^Refused to auto-commit\b/u;

/** Opens the note of a Builder that stopped again after Vibe told it to carry on. */
export const VIBE_BUILDER_NUDGED_LEAD = "The Builder was nudged to carry on and stopped again.";

const nudgedInVain = guide(
  "The Builder was nudged to carry on but stopped again, so check its chat, then retry.",
  "open-chat",
  RETRY_HELPS,
);

const unknownReason = guide(
  "Solla does not know why this ticket stopped, so open its chat to check.",
  "open-chat",
  RETRY_HELPS,
);

const restarted = (message: string) =>
  guide(
    `Solla restarted and the ${roleIn(message) ?? "agent"} could not carry on by itself, so retry.`,
    "retry",
  );

const archiveInTheWay = guide(
  "A zip or other archive is in the ticket's folder, so have it moved or deleted, then retry.",
  "open-chat",
  RETRY_HELPS,
);

/** A role that cannot reach its provider. The Merge Agent's model is a board setting. */
function providerRefusal(message: string, reason: "limit" | "sign-in"): VibeAttentionGuide {
  const role = roleIn(message);
  if (role === "Merge Agent") {
    return reason === "limit"
      ? guide(
          "The Merge Agent reached its usage limit, so switch its model in the board's settings and retry.",
          "retry",
        )
      : guide(
          "The Merge Agent is signed out, so sign in to its account or switch its model, then retry.",
          "retry",
        );
  }
  return reason === "limit"
    ? guide(
        `The ${role ?? "agent"} reached its usage limit, so switch its model or account.`,
        "choose-model",
        RETRY_HELPS,
      )
    : guide(
        `The ${role ?? "agent"} is signed out, so sign in to its account or switch its model, then retry.`,
        "choose-model",
        RETRY_HELPS,
      );
}

function describeSetupFailed(message: string): VibeAttentionGuide {
  if (message.startsWith("There is no model")) {
    const role = roleIn(message);
    return role === "Merge Agent"
      ? guide(
          "The Merge Agent has no model, so choose one in the board's settings, then retry.",
          "retry",
        )
      : guide(
          `The ${role ?? "Builder"} has no model, so choose one, then retry.`,
          "choose-model",
          RETRY_HELPS,
        );
  }
  if (/^Could not (?:open|move) .*\bchat\b/u.test(message)) {
    return guide("Solla could not open the ticket's chat, so retry.", "retry");
  }
  if (message.startsWith("Vibe requires a Git target branch")) return noRecoveryTarget;
  return guide(
    "Solla could not set up the ticket's folder, so fix the cause in the technical note, then retry.",
    "retry",
  );
}

const noRecoveryTarget = guide(
  "This failed deploy has no Git branch to fix, so settle it in Merge History.",
  "release-history",
);

const unresolvedDeploys = guide(
  "Several deploys failed, so settle them in Merge History.",
  "release-history",
);

function describeTurnFailed(message: string): VibeAttentionGuide {
  if (RESTART_PATTERN.test(message)) return restarted(message);
  if (/\binterrupted \d+ consecutive times\b/u.test(message)) {
    return guide(
      `The ${roleIn(message) ?? "agent"} kept getting interrupted, so retry, or open its chat if it happens again.`,
      "retry",
    );
  }
  if (message.startsWith("The fix is merged at")) {
    return guide(
      "The fix is merged but could not be deployed, so fix the cause in the technical note and retry the deploy.",
      "retry",
    );
  }
  if (
    message.startsWith("Handle the failures from Merge History") ||
    message.startsWith("Handle the failures from Release History")
  ) {
    return unresolvedDeploys;
  }
  if (message.startsWith("Vibe requires a Git target branch")) return noRecoveryTarget;
  if (message.startsWith("Deploy failed due to authentication")) {
    return guide(
      "The deploy needs a sign-in or permission, so fix that and retry it in Merge History.",
      "release-history",
    );
  }
  if (message.startsWith("Deploy failed due to host")) {
    return guide(
      "Something on the computer stopped the deploy, so fix that and retry it in Merge History.",
      "release-history",
    );
  }
  if (
    message.startsWith("A merge containing only recovery work") ||
    message.startsWith("A release containing only recovery work") ||
    message.startsWith("The merged fix was deployed, but")
  ) {
    return guide(
      "The deploy failed again after a fix, so look at it in Merge History before you retry.",
      "release-history",
      RETRY_HELPS,
    );
  }
  if (SIGN_IN_PATTERN.test(message)) return providerRefusal(message, "sign-in");
  if (message.startsWith("Reviewer ")) {
    return guide("The Reviewer ran into an error, so retry the review.", "retry");
  }
  if (message.startsWith("Merge Agent ") || message.startsWith("Release Agent ")) {
    return guide("The Merge Agent ran into an error, so retry the merge.", "retry");
  }
  return guide("The Builder ran into an error, so retry to let it carry on.", "retry");
}

function describeStopped(message: string): VibeAttentionGuide {
  if (RESTART_PATTERN.test(message)) return restarted(message);
  if (/^Device resource lease\b/u.test(message)) {
    return guide(
      "You took back a device this ticket was using, so retry when it may use it again.",
      "retry",
    );
  }
  if (message.startsWith("Merge Agent ") || message.startsWith("Release Agent ")) {
    return guide("The merge check was stopped before it finished, so retry the merge.", "retry");
  }
  if (message.startsWith("The provider sent nothing")) {
    return guide(
      `The ${roleIn(message) ?? "agent"} went quiet and did not come back, so retry.`,
      "retry",
    );
  }
  return unknownReason;
}

function describeReviewNotSubmitted(message: string): VibeAttentionGuide {
  if (RESTART_PATTERN.test(message)) return restarted(message);
  if (ARCHIVE_PATTERN.test(message)) return archiveInTheWay;
  if (message.startsWith("No verifiable checkout snapshot")) {
    return guide(
      "Solla cannot check a folder without Git, so look at the work yourself and accept it.",
      "accept",
    );
  }
  if (/\bchat did not stop\b/u.test(message)) {
    return {
      ...guide(
        "The chat of a cancelled review is still running, so stop it there, then retry.",
        "open-chat",
        RETRY_HELPS,
      ),
      ...(roleIn(message) === "Reviewer" ? { chat: "reviewer" as const } : {}),
    };
  }
  if (/^(?:Cannot verify the inspection folder|Could not verify the checkout)/u.test(message)) {
    return guide(
      "Solla could not read the ticket's files, so check that its folder opens, then retry.",
      "retry",
    );
  }
  if (message.startsWith("Merge Agent ") || message.startsWith("Release Agent ")) {
    return guide("The Merge Agent stopped without a decision, so retry the merge.", "retry");
  }
  if (message.startsWith("Reviewed checkout changed")) {
    return guide("The files changed after the review, so retry for a new one.", "retry");
  }
  if (/\bscreenshots?\b/iu.test(message)) {
    return guide(
      "The work holds screenshots nobody asked for, so have them taken out, then retry.",
      "open-chat",
      RETRY_HELPS,
    );
  }
  return guide("The review did not finish, so retry it.", "retry");
}

function describeDispatchFailed(message: string): VibeAttentionGuide {
  if (/\busage or credit limit\b/iu.test(message)) return providerRefusal(message, "limit");
  if (SIGN_IN_PATTERN.test(message)) return providerRefusal(message, "sign-in");
  if (RESTART_PATTERN.test(message)) return restarted(message);
  if (message.startsWith("Cannot read the builder chat")) {
    return guide(
      "Solla could not read the ticket's chat, so check the computer's connection, then retry.",
      "retry",
    );
  }
  return guide(
    `The ${roleIn(message) ?? "agent"} could not start, so retry, or switch its model if it happens again.`,
    "retry",
  );
}

function describeMergeBlocked(attention: VibeAttentionInput): VibeAttentionGuide {
  const { message, stoppedBy } = attention;
  if (isVibeReleaseRetestPause(attention)) {
    return guide(
      "The review no longer covers this work, so send the ticket back to the queue for a new one.",
      "requeue",
    );
  }
  if (isVibeMergeBlockedByLocalChanges(message)) {
    return guide(
      "Unsaved changes in the target folder block this merge, so stash them and retry.",
      "stash-retry",
    );
  }
  if (stoppedBy?.kind === "owner" || message.startsWith(VIBE_MERGE_CANCELLED_PREFIX)) {
    return guide("You cancelled this merge, so retry it when you want it to land.", "retry");
  }
  if (
    stoppedBy !== undefined ||
    /^(?:The chat ".*"|Another chat|Someone) stopped the merge into /u.test(message)
  ) {
    return guide("Another chat stopped this merge, so retry it if it should still land.", "retry");
  }
  if (message.startsWith("The tickets in this merge group no longer merge into the same branch")) {
    return guide(
      "These tickets no longer merge into the same branch, so undo the group and merge them one by one.",
      "undo-group",
    );
  }
  if (message.startsWith("The merge check of ") || message.startsWith("The release check of ")) {
    return guide(
      "The merge check found a problem in this merge group, so read it, then retry or undo the group.",
      "retry",
    );
  }
  if (/^This (?:merge was held until|ticket was to merge together with) /u.test(message)) {
    return /\bbranch took in the work of\b/u.test(message)
      ? guide(
          "The ticket this merge waited for is gone, so retry to land this one with that work in it.",
          "retry",
        )
      : guide("The ticket this merge waited for is gone, so retry to merge without it.", "retry");
  }
  if (/\bcontain each other's work\b/u.test(message)) {
    return guide(
      "Two tickets hold each other's work, so retry to merge this one with both in it.",
      "retry",
    );
  }
  if (/\bNothing was closed or deleted\. Retry\b/u.test(message)) {
    return guide(
      "Another ticket was to bring this work along but did not, so retry to let this one go on alone.",
      "retry",
    );
  }
  if (message.startsWith("Conflicts remain in ")) {
    return guide(
      "This work conflicts with newer changes, so retry and the Builder can sort them out.",
      "retry",
    );
  }
  if (/\bdid not finish within\b|\bminutes without progress\b/u.test(message)) {
    return guide("The merge took too long and was stopped, so retry it.", "retry");
  }
  if (/\b(?:Merge|Release) Agent (?:chat|changed files)\b/u.test(message)) {
    return guide("The merge check did not finish, so retry the merge.", "retry");
  }
  return guide(
    "The merge did not go through, so check the technical note, then retry it.",
    "retry",
  );
}

function describeKind(attention: VibeAttentionInput): VibeAttentionGuide {
  const { kind, message } = attention;
  if (message.startsWith(VIBE_BUILDER_NUDGED_LEAD)) return nudgedInVain;
  switch (kind) {
    case "setup-failed":
      return describeSetupFailed(message);
    case "low-disk":
      return guide(
        "This computer is low on disk space, so free some up and the ticket goes on by itself.",
        "retry",
      );
    case "usage-limit":
      return providerRefusal(message, "limit");
    case "turn-failed":
      return describeTurnFailed(message);
    case "stopped":
      return describeStopped(message);
    case "no-submit": {
      const brokenWait = describeBrokenWait(message);
      if (brokenWait !== null) return brokenWait;
      if (message.startsWith(VIBE_BLOCKED_CHECK_PREFIX)) {
        return guide(
          plainAsk(attention.ask) ??
            "The Builder is stuck on a check, so open its chat to see what it needs.",
          "open-chat",
          RETRY_HELPS,
        );
      }
      if (message.startsWith("Review held.")) {
        return guide(
          "The Builder keeps handing in with checks still open, so open its chat to see why.",
          "open-chat",
          RETRY_HELPS,
        );
      }
      return guide("The Builder stopped before it was done, so retry to let it carry on.", "retry");
    }
    case "review-not-submitted":
      return describeReviewNotSubmitted(message);
    case "reviewer-edited": {
      if (attention.reviewerEditPause?.cancelling) {
        return guide("You cancelled this check, so wait a moment while Solla stops it.", "none");
      }
      const check =
        attention.reviewerEditPause?.source === "release" ||
        /\b(?:merge|release) audit\b/u.test(message)
          ? "merge check"
          : "review";
      return attention.reviewerEditPause?.verificationFailed === true ||
        message.startsWith("The checkout could not be verified")
        ? guide(
            `Solla could not check the files after the ${check}, so look at them and decide whether to go on.`,
            "inspect-changes",
          )
        : guide(
            `Files changed during the ${check}, so look at them and decide whether to go on.`,
            "inspect-changes",
          );
    }
    case "reviewer-edit-cancelled":
      return guide("You cancelled the paused check, so retry when you want a new one.", "retry");
    case "review-commit-blocked":
    case "release-commit-blocked":
      return ARCHIVE_PATTERN.test(message)
        ? archiveInTheWay
        : guide(
            "Solla could not save the checked files to Git, so fix the cause in the technical note, then retry.",
            "retry",
          );
    case "review-cap":
      return message.startsWith("Review stopped")
        ? guide(
            "Some checks cannot be proven on this computer, so accept the work, or retry to try again.",
            "accept",
            RETRY_HELPS,
          )
        : guide(
            "The review rounds are used up, so retry for more rounds or accept the work as it is.",
            "retry",
          );
    case "owner-attestation":
      return guide(
        "Only the checks that need you are left, so confirm each one with what you saw.",
        "attest",
      );
    case "owner-question":
      return guide("An agent has a question, so answer it in the ticket's chat.", "open-chat");
    case "scheduler-timeout":
      return message.startsWith(VIBE_COMPUTER_BUSY_PREFIX)
        ? guide(
            "This computer was too busy to check the work, so retry when it has time for it.",
            "retry",
          )
        : guide("This step took too long and was stopped, so retry it.", "retry");
    case "merge-blocked":
      return describeMergeBlocked(attention);
    case "chat-deleted":
      return guide("The ticket's chat is gone, so retry to go on in a new one.", "retry");
    case "dispatch-failed":
      return describeDispatchFailed(message);
    default:
      kind satisfies never;
      return unknownReason;
  }
}

/**
 * What a paused ticket needs from the person: one plain sentence and the action that answers it.
 *
 * Read from the stored note, so tickets paused by an older version get a sentence as well, and
 * the note itself stays as it was written. `item` refines the answer where the ticket's own state
 * decides it.
 */
export function describeVibeAttention(
  attention: VibeAttentionInput,
  item?: VibeAttentionItem,
): VibeAttentionGuide {
  if (item) {
    const recovery = item.deployRecovery;
    if (vibeItemHoldVetoed(item)) {
      return guide(
        "You let other work go ahead of this fix, so start it or put its hold back when you are ready.",
        "none",
      );
    }
    if (recovery?.capacityHold) return unresolvedDeploys;
    if (recovery?.targetBranch === null) return noRecoveryTarget;
    // Only a server that can switch the paused role by itself says which one it is.
    if (item.usagePause) {
      return guide(
        `The ${VIBE_MODEL_ROLE_LABELS[item.usagePause.role]} is out of usage, so switch its model or account to go on.`,
        "switch-model",
        RETRY_HELPS,
      );
    }
  }
  return describeKind(attention);
}

type VibeCleanupRole = "Builder" | "Advisor" | "Reviewer" | "Deploy";

/** Opens the note Solla leaves after it closes the processes of a role's ended session. */
export const vibeSessionCleanupLead = (role: VibeCleanupRole, retired: boolean) =>
  `${role} session ${retired ? "retired" : "interrupted"}.`;

const SESSION_CLEANUP_PATTERN =
  /^(?:Builder|Advisor|Reviewer|Deploy) session (?:interrupted|retired)\./u;

/**
 * True for a note about closing an ended session's processes. It says nothing about what the
 * ticket is doing, so it belongs in the activity history and not on a card.
 */
export const isVibeSessionCleanupNote = (text: string) =>
  SESSION_CLEANUP_PATTERN.test(text.trimStart());
