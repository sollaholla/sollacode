import {
  AGENT_BUILDER_THREAD_ID,
  ORCHESTRATOR_THREAD_ID,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationShellSnapshot,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { projectStorageCleanupRecipients } from "./storageCleanup.ts";

const NOW = "2026-12-01T18:00:00.000Z";
const PROJECT_ID = ProjectId.make("project-acme");

function makeThread(
  overrides: Partial<OrchestrationThreadShell> & { readonly id: ThreadId },
): OrchestrationThreadShell {
  return {
    projectId: PROJECT_ID,
    title: "Acme thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    latestUserMessageAt: NOW,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    isSideChat: false,
    sideChatParentThreadId: null,
    session: null,
    ...overrides,
  };
}

function makeSnapshot(
  threads: ReadonlyArray<OrchestrationThreadShell>,
): OrchestrationShellSnapshot {
  return {
    snapshotSequence: 1,
    updatedAt: NOW,
    projects: [
      {
        id: PROJECT_ID,
        title: "Acme",
        workspaceRoot: "/Users/me/Acme",
        defaultModelSelection: null,
        scripts: [],
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        id: ProjectId.make("project-maintenance"),
        title: "Storage cleanup",
        workspaceRoot: "/Users/me/.solla-code/maintenance/storage-cleanup",
        defaultModelSelection: null,
        scripts: [],
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    threads,
  };
}

describe("projectStorageCleanupRecipients", () => {
  it("excludes orphaned side chats and side chats whose parent is archived, settled, or snoozed", () => {
    const activeParent = makeThread({ id: ThreadId.make("parent-active") });
    const archivedParent = makeThread({
      id: ThreadId.make("parent-archived"),
      archivedAt: "2026-11-01T00:00:00.000Z",
    });
    const settledParent = makeThread({
      id: ThreadId.make("parent-settled"),
      settledOverride: "settled",
      settledAt: "2026-11-15T00:00:00.000Z",
    });
    const snoozedParent = makeThread({
      id: ThreadId.make("parent-snoozed"),
      snoozedUntil: "2099-01-01T00:00:00.000Z",
    });

    const activeSideChat = makeThread({
      id: ThreadId.make("side-live"),
      isSideChat: true,
      sideChatParentThreadId: activeParent.id,
    });
    const orphanedMissingParent = makeThread({
      id: ThreadId.make("side-orphan-deleted-parent"),
      isSideChat: true,
      sideChatParentThreadId: ThreadId.make("deleted-parent"),
    });
    const orphanedNullParent = makeThread({
      id: ThreadId.make("side-orphan-null-parent"),
      isSideChat: true,
      sideChatParentThreadId: null,
    });
    const archivedParentSideChat = makeThread({
      id: ThreadId.make("side-under-archived"),
      isSideChat: true,
      sideChatParentThreadId: archivedParent.id,
    });
    const settledParentSideChat = makeThread({
      id: ThreadId.make("side-under-settled"),
      isSideChat: true,
      sideChatParentThreadId: settledParent.id,
    });
    const snoozedParentSideChat = makeThread({
      id: ThreadId.make("side-under-snoozed"),
      isSideChat: true,
      sideChatParentThreadId: snoozedParent.id,
    });
    const cyclicA = makeThread({
      id: ThreadId.make("side-cycle-a"),
      isSideChat: true,
      sideChatParentThreadId: ThreadId.make("side-cycle-b"),
    });
    const cyclicB = makeThread({
      id: ThreadId.make("side-cycle-b"),
      isSideChat: true,
      sideChatParentThreadId: ThreadId.make("side-cycle-a"),
    });
    const orchestrator = makeThread({ id: ORCHESTRATOR_THREAD_ID });
    const builder = makeThread({ id: AGENT_BUILDER_THREAD_ID });

    const { eligible, skipped } = projectStorageCleanupRecipients(
      makeSnapshot([
        activeParent,
        archivedParent,
        settledParent,
        snoozedParent,
        activeSideChat,
        orphanedMissingParent,
        orphanedNullParent,
        archivedParentSideChat,
        settledParentSideChat,
        snoozedParentSideChat,
        cyclicA,
        cyclicB,
        orchestrator,
        builder,
      ]),
      NOW,
    );

    expect(eligible.map((thread) => thread.id)).toEqual([activeParent.id, activeSideChat.id]);
    expect(skipped).toBe(10);
  });

  it("excludes every Vibe role thread and side chat under a Vibe thread", () => {
    const userChat = makeThread({ id: ThreadId.make("user-chat") });
    const vibeWorker = makeThread({ id: ThreadId.make("vibe-item:item-1:abcd") });
    const vibeReview = makeThread({
      id: ThreadId.make("vibe-review:item-1:1"),
      isSideChat: true,
      sideChatParentThreadId: vibeWorker.id,
    });
    const vibeAdvisor = makeThread({
      id: ThreadId.make("vibe-advisor:item-1:start"),
      isSideChat: true,
      sideChatParentThreadId: vibeWorker.id,
    });
    const vibeRelease = makeThread({ id: ThreadId.make("vibe-release:project-acme") });
    const vibeDeploy = makeThread({ id: ThreadId.make("vibe-deploy:rel-1:abcd") });
    const vibeIntake = makeThread({ id: ThreadId.make("vibe-intake:project-acme:abcd") });
    const vibeTag = makeThread({ id: ThreadId.make("vibe-tag:project-acme:abcd") });
    const childUnderVibe = makeThread({
      id: ThreadId.make("custom-side-under-vibe"),
      isSideChat: true,
      sideChatParentThreadId: vibeWorker.id,
    });

    const { eligible } = projectStorageCleanupRecipients(
      makeSnapshot([
        userChat,
        vibeWorker,
        vibeReview,
        vibeAdvisor,
        vibeRelease,
        vibeDeploy,
        vibeIntake,
        vibeTag,
        childUnderVibe,
      ]),
      NOW,
    );

    expect(eligible.map((thread) => thread.id)).toEqual([userChat.id]);
  });
});
