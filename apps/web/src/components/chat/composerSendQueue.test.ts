import { describe, expect, it } from "vite-plus/test";

import { backgroundSendInterruption } from "@t3tools/shared/heldMessages";

import { shouldHoldComposerSend } from "./composerSendQueue";

describe("composer send hold", () => {
  it("holds a send that would stop running background tasks", () => {
    expect(
      shouldHoldComposerSend({
        wouldStopBackgroundTasks: true,
        hasSendableContent: true,
        sendNow: false,
      }),
    ).toBe(true);
  });

  it("sends straight through when no background work is at risk", () => {
    expect(
      shouldHoldComposerSend({
        wouldStopBackgroundTasks: false,
        hasSendableContent: true,
        sendNow: false,
      }),
    ).toBe(false);
  });

  it("honours send-anyway", () => {
    // The override behind the warned control: the user has accepted the cost.
    expect(
      shouldHoldComposerSend({
        wouldStopBackgroundTasks: true,
        hasSendableContent: true,
        sendNow: true,
      }),
    ).toBe(false);
  });

  it("never holds an empty composer", () => {
    // An empty send is not a follow-up; holding one would show "waiting to
    // send" over a message that does not exist, and the same press also drives
    // unrelated composer actions.
    expect(
      shouldHoldComposerSend({
        wouldStopBackgroundTasks: true,
        hasSendableContent: false,
        sendNow: false,
      }),
    ).toBe(false);
  });
});

describe("backgroundSendInterruption", () => {
  it("is destructive only while a turn is running over background tasks", () => {
    // Deep Code's one-shot transport refuses a live steer, so the send has
    // to interrupt the turn -- and take its tasks with it.
    expect(
      backgroundSendInterruption({
        hasRunningBackgroundTask: true,
        turnRunning: true,
        providerDriver: "deepcode",
      }),
    ).toBe("interrupt-turn");
  });

  it("destroys nothing for a provider that steers the live turn", () => {
    // The message joins the running turn instead of interrupting it, so every
    // background task under that turn survives. Naming only Grok here offered
    // to kill tasks on every Antigravity, Claude, Codex, Cursor and OpenCode send.
    for (const providerDriver of [
      "antigravity",
      "claudeAgent",
      "codex",
      "cursor",
      "grok",
      "muse",
      "opencode",
    ]) {
      expect(
        backgroundSendInterruption({
          hasRunningBackgroundTask: true,
          turnRunning: true,
          providerDriver,
        }),
      ).toBeNull();
    }
  });

  it("honors the external provider's declared steering support", () => {
    for (const supportsLiveSteering of [true, false]) {
      expect(
        backgroundSendInterruption({
          hasRunningBackgroundTask: true,
          turnRunning: true,
          providerDriver: "mcpBridge",
          supportsLiveSteering,
        }),
      ).toBe(supportsLiveSteering ? null : "interrupt-turn");
    }
  });

  it("protects tasks that survive the turn when the send replaces their session", () => {
    expect(
      backgroundSendInterruption({
        hasRunningBackgroundTask: true,
        turnRunning: false,
        providerDriver: "codex",
        replacesSession: true,
      }),
    ).toBe("replace-session");
  });

  it("treats an unrecognised driver as unable to steer", () => {
    // Fail closed: a driver this build does not ship must never silently lose
    // someone's background work.
    expect(
      backgroundSendInterruption({
        hasRunningBackgroundTask: true,
        turnRunning: true,
        providerDriver: "nimbus-quill",
      }),
    ).toBe("interrupt-turn");
  });

  it("destroys nothing on an idle thread", () => {
    // A backgrounded task outliving its turn is the point of backgrounding it,
    // and there is no turn to interrupt. Treating tasks alone as destructive
    // stopped work every send had no reason to touch, and let a task whose
    // completion never arrived hold messages until the panel aged it out.
    expect(
      backgroundSendInterruption({
        hasRunningBackgroundTask: true,
        turnRunning: false,
        providerDriver: "claudeAgent",
      }),
    ).toBeNull();
  });

  it("destroys nothing when no background task is running", () => {
    expect(
      backgroundSendInterruption({
        hasRunningBackgroundTask: false,
        turnRunning: true,
        providerDriver: "claudeAgent",
      }),
    ).toBeNull();
  });

  it("exempts a running Grok session", () => {
    // Grok queues the message itself and keeps its tasks.
    expect(
      backgroundSendInterruption({
        hasRunningBackgroundTask: true,
        turnRunning: true,
        providerDriver: "grok",
      }),
    ).toBeNull();
  });

  it("treats an unknown driver as destructive", () => {
    // The exemption is a claim about a specific runtime; anything unrecognised
    // gets the warning rather than a silent assumption it survives.
    expect(
      backgroundSendInterruption({
        hasRunningBackgroundTask: true,
        turnRunning: true,
        providerDriver: null,
      }),
    ).toBe("interrupt-turn");
  });
});
