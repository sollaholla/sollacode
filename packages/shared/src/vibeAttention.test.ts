import { VibeAttentionKind, type VibeItem } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  formatVibeMergeStopped,
  VIBE_COMPUTER_BUSY_PREFIX,
  VIBE_RELEASE_RETEST_PREFIX,
} from "./vibe.ts";
import {
  describeVibeAttention,
  isVibeSessionCleanupNote,
  VIBE_BUILDER_NUDGED_LEAD,
  vibeSessionCleanupLead,
  vibeWaitChatGoneLead,
  vibeWaitExpiredLead,
  type VibeAttentionAction,
  type VibeAttentionInput,
} from "./vibeAttention.ts";

type Case = readonly [
  kind: VibeAttentionKind,
  message: string,
  action: VibeAttentionAction,
  /** Words the sentence must hold. */
  says: RegExp,
  retryHelps: boolean,
];

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

/** Notes as Solla writes them, with the ids, commits and paths they carry. */
const CASES: ReadonlyArray<Case> = [
  [
    "setup-failed",
    "Could not create branch vibe/acme from main: fatal: /Users/me/acme is locked",
    "retry",
    /set up/u,
    true,
  ],
  [
    "setup-failed",
    "There is no model to run this item. Choose one in the board's settings.",
    "choose-model",
    /Builder has no model/u,
    true,
  ],
  [
    "setup-failed",
    "There is no model to run the reviewer.",
    "choose-model",
    /Reviewer has no model/u,
    true,
  ],
  [
    "setup-failed",
    "There is no model configured for the Merge Agent. Choose one in the board's settings.",
    "retry",
    /board's settings/u,
    true,
  ],
  ["setup-failed", "Could not open the item's chat: socket closed", "retry", /chat/u, true],
  ["low-disk", "Merge paused due to low disk space: 1.2 GB free.", "retry", /free some up/u, true],
  [
    "usage-limit",
    "Builder paused on a usage limit. Switch the Builder model or account to resume.",
    "choose-model",
    /The Builder .*usage limit/u,
    true,
  ],
  [
    "usage-limit",
    "Advisor paused on a usage limit: try at 3pm Switch the Advisor model.",
    "choose-model",
    /The Advisor/u,
    true,
  ],
  [
    "usage-limit",
    "Merge Agent paused on provider usage limit: 429",
    "retry",
    /board's settings/u,
    true,
  ],
  [
    "turn-failed",
    `API Error at ${COMMIT}: C14 stream closed`,
    "retry",
    /Builder ran into an error/u,
    true,
  ],
  ["turn-failed", "Reviewer turn failed: overloaded", "retry", /retry the review/u, true],
  ["turn-failed", "Merge Agent turn failed: overloaded", "retry", /retry the merge/u, true],
  [
    "turn-failed",
    "Reviewer turn failed: OAuth token expired. Please log in again.",
    "choose-model",
    /Reviewer is signed out/u,
    true,
  ],
  [
    "turn-failed",
    "Solla restarted while the reviewer was working, and it couldn't resume by itself. Choose Retry now to continue.",
    "retry",
    /Solla restarted and the Reviewer/u,
    true,
  ],
  [
    "turn-failed",
    "Builder interrupted 3 consecutive times with no progress. Inspect the latest logs or click Retry to continue.",
    "retry",
    /Builder kept getting interrupted/u,
    true,
  ],
  [
    "turn-failed",
    "The fix is merged at 0123456, but Acme 1.2 could not be deployed again: locked. Fix that, then retry the deploy.",
    "retry",
    /retry the deploy/u,
    true,
  ],
  [
    "turn-failed",
    "Handle the failures from Merge History, then Abandon deploy & delete this alert.",
    "release-history",
    /Merge History/u,
    false,
  ],
  [
    "turn-failed",
    "Vibe requires a Git target branch before recovery can run.",
    "release-history",
    /Merge History/u,
    false,
  ],
  [
    "turn-failed",
    "Deploy failed due to authentication or permissions. Fix credentials/permissions and retry deploy in Merge History.",
    "release-history",
    /sign-in or permission/u,
    false,
  ],
  [
    "turn-failed",
    "The merged fix was deployed, but that deploy failed too. Inspect the latest failure in Merge History.",
    "release-history",
    /failed again/u,
    true,
  ],
  [
    "stopped",
    "The builder was interrupted. No reason was recorded.",
    "open-chat",
    /does not know .*open its chat/u,
    true,
  ],
  [
    "stopped",
    "Something no version of Solla has written yet",
    "open-chat",
    /does not know .*open its chat/u,
    true,
  ],
  [
    "stopped",
    "The provider sent nothing for 12 minutes. Solla tried to restart it, but the builder did not resume.",
    "retry",
    /Builder went quiet/u,
    true,
  ],
  [
    "stopped",
    'Device resource lease "GPU" was revoked by the owner.',
    "retry",
    /took back a device/u,
    true,
  ],
  [
    "stopped",
    "Merge Agent chat was stopped before submitting a decision.",
    "retry",
    /merge check was stopped/u,
    true,
  ],
  [
    "no-submit",
    `Inspection blocked. C14 · the export at ${COMMIT} never opens\nC3 · no device`,
    "open-chat",
    /stuck on a check.*open its chat/u,
    true,
  ],
  ["no-submit", "Review held. C1 missing, C2 stale", "open-chat", /checks still open/u, true],
  [
    "no-submit",
    "The agent stopped without handing the work in for review.",
    "retry",
    /stopped before it was done/u,
    true,
  ],
  [
    "no-submit",
    `${VIBE_BUILDER_NUDGED_LEAD} The agent stopped without handing the work in for review.`,
    "open-chat",
    /nudged to carry on but stopped again/u,
    true,
  ],
  [
    "stopped",
    `${VIBE_BUILDER_NUDGED_LEAD} The provider sent nothing for 15 minutes.`,
    "open-chat",
    /nudged to carry on but stopped again/u,
    true,
  ],
  [
    "turn-failed",
    `${VIBE_BUILDER_NUDGED_LEAD} Solla restarted while the builder was working. Last error: 503`,
    "open-chat",
    /nudged to carry on but stopped again/u,
    true,
  ],
  [
    "review-not-submitted",
    "The reviewer stopped without submitting grades, even after a reminder.",
    "retry",
    /did not finish/u,
    true,
  ],
  [
    "review-not-submitted",
    "The Reviewer chat did not stop after its review was cancelled. Stop that chat, then choose Retry now.",
    "open-chat",
    /stop it there/u,
    true,
  ],
  [
    "review-not-submitted",
    "No verifiable checkout snapshot. Inspect the folder and choose Accept explicitly, or initialize Git and retry for independent verification.",
    "accept",
    /accept it/u,
    false,
  ],
  [
    "review-not-submitted",
    "Refused to auto-commit an untracked binary archive outside .solla-cache (old.zip).",
    "open-chat",
    /archive/u,
    true,
  ],
  [
    "review-not-submitted",
    "Merge Agent finished without submitting a merge decision, even after a reminder.",
    "retry",
    /retry the merge/u,
    true,
  ],
  [
    "reviewer-edited",
    "Files changed during the review. Inspect the checkout to decide whether to continue.",
    "inspect-changes",
    /changed during the review/u,
    false,
  ],
  [
    "reviewer-edited",
    "The checkout could not be verified after the merge audit. Inspect it before deciding whether to continue.",
    "inspect-changes",
    /could not check the files after the merge check/u,
    false,
  ],
  [
    "reviewer-edit-cancelled",
    "You cancelled the paused review. Choose Retry now to start a fresh attempt in the same checkout.",
    "retry",
    /You cancelled/u,
    true,
  ],
  [
    "review-commit-blocked",
    "Could not commit the acknowledged worktree changes: hook failed",
    "retry",
    /save the checked files/u,
    true,
  ],
  [
    "release-commit-blocked",
    "Could not commit the acknowledged worktree changes: hook failed",
    "retry",
    /save the checked files/u,
    true,
  ],
  [
    "review-cap",
    "Review round limit (5) reached. Choose Retry for more rounds or Accept as-is.",
    "retry",
    /rounds are used up/u,
    true,
  ],
  [
    "review-cap",
    "Review stopped: C2, C3 require execution proof, but neither the verification runner nor attested CI is available on this host.",
    "accept",
    /accept the work/u,
    true,
  ],
  [
    "owner-attestation",
    "Review passed. Only owner-attested criteria remain: C3 (The export opens).",
    "attest",
    /confirm each one/u,
    false,
  ],
  ["owner-question", "Which colour should the banner be?", "open-chat", /answer it/u, false],
  [
    "scheduler-timeout",
    `${VIBE_COMPUTER_BUSY_PREFIX} to check this item's verification receipts.`,
    "retry",
    /when it has time/u,
    true,
  ],
  ["scheduler-timeout", "The scheduler step exceeded 90000 ms", "retry", /took too long/u, true],
  ["merge-blocked", "Git failed while merging: exit 128", "retry", /did not go through/u, true],
  [
    "merge-blocked",
    `${VIBE_RELEASE_RETEST_PREFIX} C2 needs an independent passing check`,
    "requeue",
    /back to the queue/u,
    false,
  ],
  [
    "merge-blocked",
    "The checked-out workspace has uncommitted local changes in /Users/me/acme.",
    "stash-retry",
    /stash them/u,
    false,
  ],
  [
    "merge-blocked",
    formatVibeMergeStopped({ kind: "owner" }, "main"),
    "retry",
    /You cancelled this merge/u,
    true,
  ],
  [
    "merge-blocked",
    'The chat "Acme" stopped the merge into main. Nothing landed.',
    "retry",
    /Another chat stopped/u,
    true,
  ],
  [
    "merge-blocked",
    "The tickets in this merge group no longer merge into the same branch of the same repository, so they cannot land together.",
    "undo-group",
    /undo the group/u,
    false,
  ],
  [
    "merge-blocked",
    'The merge check of "A" and "B" together found a problem: it crashes. Nothing landed.',
    "retry",
    /merge group/u,
    true,
  ],
  [
    "merge-blocked",
    'This merge was held until "A" landed, but that ticket was deleted or given up. Nothing landed. Retry merge to go on without it, set a new hold, or delete the item.',
    "retry",
    /without it/u,
    true,
  ],
  [
    "merge-blocked",
    '"A" landed, but part of this ticket\'s work did not come along. Nothing was closed or deleted. Retry merge to merge this ticket as usual, or delete it if it is no longer needed.',
    "retry",
    /go on alone/u,
    true,
  ],
  ["merge-blocked", "Conflicts remain in src/acme.ts.", "retry", /conflicts/u, true],
  [
    "merge-blocked",
    "Merging into main waited 20 minutes without progress: locked. Nothing landed.",
    "retry",
    /too long/u,
    true,
  ],
  [
    "chat-deleted",
    "The item's chat was archived. Retry to continue in a new chat; the work so far is kept.",
    "retry",
    /new one/u,
    true,
  ],
  [
    "dispatch-failed",
    "Sign in to the selected provider account. The existing builder prompt is waiting for authentication.",
    "choose-model",
    /Builder is signed out/u,
    true,
  ],
  [
    "dispatch-failed",
    "The provider reported a usage or credit limit. Check the account limits or switch accounts before retrying.",
    "choose-model",
    /usage limit/u,
    true,
  ],
  [
    "dispatch-failed",
    "The builder timed out while starting its provider.",
    "retry",
    /Builder could not start/u,
    true,
  ],
];

describe("describeVibeAttention", () => {
  it("covers every kind", () => {
    expect(new Set(CASES.map(([kind]) => kind))).toEqual(new Set(VibeAttentionKind.literals));
  });

  it.each(CASES)("%s: %s", (kind, message, action, says, retryHelps) => {
    const described = describeVibeAttention({ kind, message });
    expect(described.sentence).toMatch(says);
    expect({ action: described.action, retryHelps: described.retryHelps }).toEqual({
      action,
      retryHelps,
    });
  });

  it("answers in one short sentence without ids, commits, paths or names from the note", () => {
    for (const [kind, message] of CASES) {
      const { sentence } = describeVibeAttention({ kind, message });
      expect(sentence).toMatch(/^[A-Z][^.\n]*\.$/u);
      expect(sentence.length, sentence).toBeLessThanOrEqual(120);
      expect(sentence).not.toMatch(/\bC\d+\b|\b[0-9a-f]{7,}\b|\/|`|Acme/u);
    }
  });

  it.each([
    ["builder", "Builder"],
    ["advisor", "Advisor"],
    ["reviewer", "Reviewer"],
    ["release", "Merge Agent"],
  ] as const)("offers the switch once the server says the %s ran out of usage", (role, name) => {
    const item = { usagePause: { role, instanceId: null, model: null } };
    for (const kind of ["usage-limit", "dispatch-failed"] as const) {
      expect(describeVibeAttention({ kind, message: "Out of usage." }, item)).toEqual({
        sentence: `The ${name} is out of usage, so switch its model or account to go on.`,
        action: "switch-model",
        retryHelps: true,
      });
    }
  });

  it("knows who stopped a merge from the ticket when the note does not say", () => {
    const attention: VibeAttentionInput = {
      kind: "merge-blocked",
      message: "Stopped.",
      stoppedBy: { kind: "owner" },
    };
    expect(describeVibeAttention(attention).sentence).toMatch(/^You cancelled this merge/u);
  });

  it("asks for nothing more while a paused check is being cancelled", () => {
    expect(
      describeVibeAttention({
        kind: "reviewer-edited",
        message: "Files changed during the release audit.",
        reviewerEditPause: { id: "pause", source: "release", cancelling: true },
      }),
    ).toMatchObject({ action: "none", retryHelps: false });
  });

  it("points at the chat that is still running", () => {
    const stuck = (role: string) =>
      describeVibeAttention({
        kind: "review-not-submitted",
        message: `The ${role} chat did not stop after its review was cancelled.`,
      }).chat;
    expect(stuck("Reviewer")).toBe("reviewer");
    expect(stuck("Builder")).toBeUndefined();
  });

  it("lets the ticket's own state decide a deploy recovery's answer", () => {
    const attention: VibeAttentionInput = { kind: "turn-failed", message: "boom" };
    const recovery = (patch: object) =>
      ({ deployRecovery: { targetBranch: "main", ...patch } }) as Pick<
        VibeItem,
        "deployRecovery" | "mergeResolution"
      >;
    expect(describeVibeAttention(attention, recovery({})).action).toBe("retry");
    expect(describeVibeAttention(attention, recovery({ targetBranch: null }))).toMatchObject({
      action: "release-history",
      retryHelps: false,
    });
    expect(describeVibeAttention(attention, recovery({ capacityHold: true }))).toMatchObject({
      action: "release-history",
      retryHelps: false,
    });
    expect(
      describeVibeAttention(attention, recovery({ holdVetoedAt: "2026-01-01T00:00:00.000Z" })),
    ).toMatchObject({ action: "none", retryHelps: false });
  });

  it("still answers for a kind from a newer version", () => {
    const attention = { kind: "from-the-future", message: "x" } as unknown as VibeAttentionInput;
    expect(describeVibeAttention(attention).sentence).toMatch(/does not know .*open its chat/u);
  });

  it("classifies both new Merge and legacy persisted Release messages consistently", () => {
    const pairs: ReadonlyArray<readonly [VibeAttentionKind, string, string]> = [
      [
        "setup-failed",
        "There is no model configured for the Merge Agent. Choose one in the board's settings.",
        "There is no model configured for the Release Agent. Choose one in the board's settings.",
      ],
      [
        "usage-limit",
        "Merge Agent paused on provider usage limit: 429",
        "Release Agent paused on provider usage limit: 429",
      ],
      [
        "turn-failed",
        "Merge Agent turn failed: overloaded",
        "Release Agent turn failed: overloaded",
      ],
      [
        "turn-failed",
        "Merge Agent turn failed: OAuth token expired. Please log in again.",
        "Release Agent turn failed: OAuth token expired. Please log in again.",
      ],
      [
        "turn-failed",
        "Handle the failures from Merge History, then Abandon deploy & delete this alert.",
        "Handle the failures from Release History, then Abandon deploy & delete this alert.",
      ],
      [
        "turn-failed",
        "A merge containing only recovery work failed to deploy. Inspect the latest failure in Merge History.",
        "A release containing only recovery work failed to deploy. Inspect the latest failure in Release History.",
      ],
      [
        "stopped",
        "Merge Agent chat was stopped before submitting a decision.",
        "Release Agent chat was stopped before submitting a decision.",
      ],
      [
        "review-not-submitted",
        "Merge Agent finished without submitting a merge decision, even after a reminder.",
        "Release Agent finished without submitting a release decision, even after a reminder.",
      ],
      [
        "reviewer-edited",
        "The checkout could not be verified after the merge audit. Inspect it before deciding whether to continue.",
        "The checkout could not be verified after the release audit. Inspect it before deciding whether to continue.",
      ],
      [
        "merge-blocked",
        'The merge check of "A" and "B" together found a problem: it crashes. Nothing landed.',
        'The release check of "A" and "B" together found a problem: it crashes. Nothing landed.',
      ],
      [
        "merge-blocked",
        "Retest before merge. C2 needs an independent passing check",
        "Retest before release. C2 needs an independent passing check",
      ],
    ];

    for (const [kind, mergeMessage, legacyReleaseMessage] of pairs) {
      const fromMerge = describeVibeAttention({ kind, message: mergeMessage });
      const fromLegacy = describeVibeAttention({ kind, message: legacyReleaseMessage });
      expect(fromLegacy, `${kind}: ${legacyReleaseMessage}`).toEqual(fromMerge);
      expect(fromMerge.sentence).not.toMatch(/\bRelease\b/u);
    }

    expect(
      describeVibeAttention({
        kind: "reviewer-edited",
        message: "The Merge Agent changed files in the worktree during audit.",
      }).sentence,
    ).toBe(
      describeVibeAttention({
        kind: "reviewer-edited",
        message: "The Release Agent changed files in the worktree during audit.",
      }).sentence,
    );
  });
});

describe("isVibeSessionCleanupNote", () => {
  it("knows the notes left behind by an ended session, rolled up or not", () => {
    const lead = vibeSessionCleanupLead("Reviewer", false);
    expect(isVibeSessionCleanupNote(`${lead} No surviving processes. (4 times)`)).toBe(true);
    expect(isVibeSessionCleanupNote(vibeSessionCleanupLead("Deploy", true))).toBe(true);
  });

  it("leaves notes about the work alone", () => {
    for (const text of [
      "The builder was stopped, so this item went to the back of the queue.",
      "Fixed the race where a Reviewer session interrupted. the queue",
      "Reviewer session started.",
    ]) {
      expect(isVibeSessionCleanupNote(text)).toBe(false);
    }
  });
});

describe("a wait nothing ended", () => {
  const sentence = (message: string) => {
    const guide = describeVibeAttention({ kind: "no-submit", message });
    expect(guide).toMatchObject({ action: "retry", retryHelps: true });
    return guide.sentence;
  };

  it("says what the ticket waited for and what to do", () => {
    const missing = " What was missing: ten scans are still running.";
    expect(sentence(vibeWaitExpiredLead("24 hours", "the Test results chat") + missing)).toBe(
      "This ticket waited 24 hours for the Test results chat and nothing came, so check on it, then retry.",
    );
    expect(sentence(vibeWaitExpiredLead("3 days", "Add a menu to merge"))).toMatch(
      /^This ticket waited 3 days for Add a menu to merge and nothing came/u,
    );
    expect(sentence(vibeWaitChatGoneLead("the Test results chat", "archived") + missing)).toBe(
      "The Test results chat this ticket waited for was archived, so get the answer another way, then retry.",
    );
  });

  it.each(["Fix /Users/me/acme", "Mail work@example.com", `Scan ${COMMIT}`, "long ".repeat(20)])(
    "leaves a technical or long name to the note: %s",
    (title) => {
      expect(sentence(vibeWaitExpiredLead("1 hour", `the ${title} chat`))).toBe(
        "This ticket waited 1 hour and nothing came, so check what it waited for, then retry.",
      );
      expect(sentence(vibeWaitChatGoneLead(`the ${title} chat`, "deleted"))).toBe(
        "The chat this ticket waited for was deleted, so get the answer another way, then retry.",
      );
    },
  );
});

describe("the Builder's own sentence", () => {
  const blocked = (ask?: string) =>
    describeVibeAttention({
      kind: "no-submit",
      message: "Inspection blocked. C1 · no device",
      ...(ask === undefined ? {} : { ask }),
    });

  it("replaces the standard one on a blocked check and leaves the button alone", () => {
    expect(blocked("Connect the test phone to this computer, then retry.")).toEqual({
      ...blocked(),
      sentence: "Connect the test phone to this computer, then retry.",
    });
    expect(blocked("  Connect the test phone ").sentence).toBe("Connect the test phone.");
  });

  it.each([
    "Blocked",
    "C14 needs a phone.",
    "Look at 0123456789abcdef first.",
    "Open /Users/me/project and look.",
    "Open C:\\Work and look.",
    "Go to https://example.com now.",
    "Ask work@example.com for access.",
    "Connect to 192.0.2.10 first.",
    "Wake studio-mac.local and retry.",
    "Connect to 2001:db8::1 first.",
    "Run `vp test` again.",
    "Connect a phone.\nThen retry.",
    "Connect a phone. Then retry.",
    `Connect ${"a very ".repeat(20)}long cable.`,
  ])("keeps the standard one instead of a technical note: %s", (ask) => {
    expect(blocked(ask)).toEqual(blocked());
  });

  it("says nothing for any other pause", () => {
    const attention = { kind: "merge-blocked", message: "The merge failed." } as const;
    expect(describeVibeAttention({ ...attention, ask: "Connect a phone." })).toEqual(
      describeVibeAttention(attention),
    );
  });
});
