// @vitest-environment happy-dom
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import { canResumeFailedThreadSession } from "@t3tools/client-runtime/state/thread-activity";
import { AsyncResult } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { Thread } from "../../types";
import { useChatPausedThreadCard } from "./useChatPausedThreadRecovery";

const envId = EnvironmentId.make("studio");
const agyInstanceId = ProviderInstanceId.make("antigravity");

const agyProvider: ServerProvider = {
  instanceId: agyInstanceId,
  driver: ProviderDriverKind.make("antigravity"),
  displayName: "AGY",
  enabled: true,
  installed: true,
  version: "1.5.31",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-14T22:45:00.000Z",
  slashCommands: [],
  skills: [],
  models: [
    {
      slug: "gemini-4-carbon-high",
      name: "Gemini 4 Carbon",
      isCustom: false,
      isDefault: true,
      capabilities: null,
    },
  ],
};

function makeThread(
  id: string,
  overrides: {
    readonly title?: string;
    readonly settledOverride?: Thread["settledOverride"];
    readonly settledAt?: Thread["settledAt"];
    readonly session?: Thread["session"];
  } = {},
): Thread {
  return {
    environmentId: envId,
    id: ThreadId.make(id),
    projectId: ProjectId.make("project-1"),
    title: overrides.title ?? "Chat",
    modelSelection: {
      instanceId: agyInstanceId,
      model: "gemini-4-carbon-high",
    },
    runtimeMode: "full-access",
    interactionMode: "agent",
    branch: "main",
    worktreePath: null,
    latestTurn: null,
    createdAt: "2026-12-14T22:00:00.000Z",
    updatedAt: "2026-12-14T22:45:00.000Z",
    archivedAt: null,
    deletedAt: null,
    settledOverride: overrides.settledOverride ?? null,
    settledAt: overrides.settledAt ?? null,
    session: overrides.session ?? {
      threadId: ThreadId.make(id),
      status: "stopped",
      providerName: "antigravity",
      providerInstanceId: agyInstanceId,
      runtimeMode: "full-access",
      activeTurnId: null,
      lastError: "You've hit your usage limit",
      updatedAt: "2026-12-14T22:45:00.000Z",
    },
    messages: [],
    proposedPlans: [],
    activities: [],
    checkpoints: [],
  };
}

describe("useChatPausedThreadCard", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function evaluateCard(input: {
    readonly thread: Thread;
    readonly activeThreadSettled?: boolean;
  }) {
    let observed: ReturnType<typeof useChatPausedThreadCard> | null = null;
    function Harness() {
      observed = useChatPausedThreadCard({
        environmentId: envId,
        routeThreadKey: `${envId}:${input.thread.id}`,
        isServerThread: true,
        activeThread: input.thread,
        activeServerThread: input.thread,
        composerDraftTarget: { environmentId: envId, threadId: input.thread.id },
        threadActivities: [],
        providerStatuses: [agyProvider],
        canResumeTogether: false,
        resumableSessionFailure: canResumeFailedThreadSession(input.thread),
        activeThreadSettled: input.activeThreadSettled,
        activeProviderAuthenticationPaused: false,
        dismissedServerError: null,
        unsentMessageId: null,
        requestProviderAccountSwitch: vi.fn(),
        onResumeIncompleteTurn: vi.fn(),
        sendUnsentMessageAgain: vi.fn(),
        updateThreadMetadata: vi.fn(async () => AsyncResult.success(undefined)),
        setComposerDraftModelSelection: vi.fn(),
        setPendingUsageLockedSwitch: vi.fn(),
        describeModelSelectionName: () => "Gemini 4 Carbon",
        findUsageLockedSwitchCandidates: () => [],
        resumeOthersBehindThisChat: vi.fn(async () => undefined),
      });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    return observed!;
  }

  it("shows the paused card for an unsettled user thread on a real usage limit", async () => {
    const result = await evaluateCard({ thread: makeThread("user-chat-1") });
    expect(result.threadPause?.title).toBe("AGY is out of usage");
  });

  it("suppresses the paused card on Vibe-managed threads, explicitly settled threads, and auto-settled threads", async () => {
    const vibeDeploy = await evaluateCard({
      thread: makeThread("vibe-deploy:release-1", { title: "Deploy main" }),
    });
    expect(vibeDeploy.threadPause).toBeNull();

    const vibeWorker = await evaluateCard({
      thread: makeThread("vibe-item:item-1:worker"),
    });
    expect(vibeWorker.threadPause).toBeNull();

    const explicitlySettled = await evaluateCard({
      thread: makeThread("user-chat-settled", {
        settledOverride: "settled",
        settledAt: "2026-12-14T22:46:00.000Z",
      }),
    });
    expect(explicitlySettled.threadPause).toBeNull();

    const autoSettled = await evaluateCard({
      thread: makeThread("user-chat-auto-settled"),
      activeThreadSettled: true,
    });
    expect(autoSettled.threadPause).toBeNull();
  });

  it("does not label an Antigravity ACP handshake/glog dump as out of usage on an unsettled user thread", async () => {
    const acpDump = [
      'logout":{}},"_meta":{"antigravity":{"tier":true,"systemPrompt":{"append":true},"autoReview":true,"turnUsage":true}}},"agentInfo":{"name":"Antigravity ACP Server","version":"1.5.31"},"authMethods":[{"id":"oauth-personal"}]}',
      "I1214 22:43:51.655360      84 auth.go:322] applyAuthResult: email=work@example.com, authMethod=consumer, quotaProject=",
    ].join("\n");
    const result = await evaluateCard({
      thread: makeThread("user-chat-acp", {
        session: {
          ...makeThread("user-chat-acp").session!,
          lastError: acpDump,
        },
      }),
    });
    expect(result.threadPause?.title).toBe("AGY stopped");
  });
});
