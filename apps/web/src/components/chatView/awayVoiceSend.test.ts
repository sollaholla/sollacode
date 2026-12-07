import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { DraftId } from "../../composerDraftStore";
import { resolveAwayVoiceSendTarget } from "./useChatViewSendActions";

describe("resolveAwayVoiceSendTarget", () => {
  const envA = EnvironmentId.make("env-studio-mac");
  const envB = EnvironmentId.make("env-remote-win");
  const threadAId = ThreadId.make("thread-a");
  const threadBId = ThreadId.make("thread-b");

  const threadA = {
    id: threadAId,
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-4-6",
    },
    runtimeMode: "approval-required" as const,
    interactionMode: "plan" as const,
  };

  const threadB = {
    id: threadBId,
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
  };

  it("uses the pinned target thread's environment, model, runtimeMode, and interactionMode after navigating to another thread on another host", () => {
    const targetRef: ScopedThreadRef = { environmentId: envA, threadId: threadAId };
    const resolved = resolveAwayVoiceSendTarget({
      target: targetRef,
      composerDraftTarget: { environmentId: envB, threadId: threadBId },
      activeEnvironmentId: envB,
      activeThread: threadB,
      isServerThread: true,
      lookupThread: (ref) =>
        ref.environmentId === envA && ref.threadId === threadAId ? threadA : null,
    });

    expect(resolved).toEqual({
      draftTarget: targetRef,
      environmentId: envA,
      thread: threadA,
    });
  });

  it("still sends to a pinned server thread when the user navigated onto a local draft route", () => {
    const targetRef: ScopedThreadRef = { environmentId: envA, threadId: threadAId };
    const resolved = resolveAwayVoiceSendTarget({
      target: targetRef,
      composerDraftTarget: "draft-1" as DraftId,
      activeEnvironmentId: envB,
      activeThread: null,
      isServerThread: false,
      lookupThread: (ref) =>
        ref.environmentId === envA && ref.threadId === threadAId ? threadA : null,
    });

    expect(resolved).toEqual({
      draftTarget: targetRef,
      environmentId: envA,
      thread: threadA,
    });
  });

  it("returns null if the pinned server thread cannot be resolved instead of falling back to the active thread", () => {
    const targetRef: ScopedThreadRef = { environmentId: envA, threadId: threadAId };
    const resolved = resolveAwayVoiceSendTarget({
      target: targetRef,
      composerDraftTarget: { environmentId: envB, threadId: threadBId },
      activeEnvironmentId: envB,
      activeThread: threadB,
      isServerThread: true,
      lookupThread: () => null,
    });

    expect(resolved).toBeNull();
  });
});
