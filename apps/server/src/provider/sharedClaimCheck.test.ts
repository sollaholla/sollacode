import { ThreadId, TurnId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import { unrecordedSubmission } from "./sharedClaimCheck.ts";
import { SharedContextState, type SharedRequestReceiptRef } from "./sharedContextState.ts";

const receipt = (overrides: Partial<SharedRequestReceiptRef> = {}): SharedRequestReceiptRef => ({
  kind: "recorded_submission",
  toolName: "vibe_submit_work",
  receiptId: "submit-1",
  summary: "Submitted",
  recordedAt: 1,
  ...overrides,
});

const recordOf = (chatId: string, receipts: ReadonlyArray<SharedRequestReceiptRef> = []) => ({
  ...new SharedContextState().upsertRequest({
    chatId: ThreadId.make(chatId),
    requestId: TurnId.make("request-1"),
    workingDirectory: "/work",
    mode: "default",
    message: "Build the export page",
    followUp: false,
    timestamp: 1,
  }),
  receipts,
});

const worker = "vibe-item:sample:worker";

describe("unrecordedSubmission", () => {
  it.each([
    "Done. Submitted with `vibe_submit_work`.",
    "All checks pass.\nI handed it in for review.",
    "The review was submitted; grades are A+ across the board.",
    `${"Long report. ".repeat(2_000)}Work submitted.`,
  ])("finds the claim in %j", (reply) => {
    assert.equal(unrecordedSubmission(recordOf(worker), reply), "vibe_submit_work");
  });

  it.each([
    "Not submitted yet: two tests fail.",
    "I couldn't submit it. The form is submitted only after sign-in.",
    "Once this is submitted, the reviewer starts.",
    "The submission failed, so nothing was submitted because the server refused it.",
    "The export page is built.",
    "",
  ])("leaves %j alone", (reply) => {
    assert.isUndefined(unrecordedSubmission(recordOf(worker), reply));
  });

  it("accepts the claim once this request has the receipt", () => {
    assert.isUndefined(unrecordedSubmission(recordOf(worker, [receipt()]), "Submitted."));
  });

  it("does not take an earlier request's receipt, another tool's, or a failure as proof", () => {
    for (const other of [
      receipt({ earlier: true }),
      receipt({ toolName: "send_message" }),
      receipt({ kind: "progress_note" }),
    ]) {
      assert.equal(
        unrecordedSubmission(recordOf(worker, [other]), "Submitted."),
        "vibe_submit_work",
      );
    }
  });

  it("knows which hand-in each Vibe chat makes, and checks no other chat", () => {
    const reply = "Submitted.";
    assert.equal(unrecordedSubmission(recordOf("vibe-review:sample"), reply), "vibe_submit_review");
    assert.equal(
      unrecordedSubmission(recordOf("vibe-release:sample"), reply),
      "vibe_submit_release_decision",
    );
    assert.equal(
      unrecordedSubmission(recordOf("vibe-deploy:sample"), reply),
      "vibe_submit_deploy_result",
    );
    assert.isUndefined(unrecordedSubmission(recordOf("ordinary-chat"), reply));
  });
});
