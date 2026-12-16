import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ORCHESTRATOR_THREAD_ID,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
} from "@t3tools/contracts";

import {
  DEFAULT_SHARED_BACKEND_ELIGIBILITY_POLICY,
  evaluateSharedBackendEligibility,
  resolveEffectiveSharedConcurrency,
  resolveEffectiveSharedModelSelection,
  type SharedBackendEligibilityContext,
} from "./eligibility.ts";

const agyInstance = ProviderInstanceId.make("antigravity");
const claudeInstance = ProviderInstanceId.make("claudeAgent");
const projectA = ProjectId.make("project-acme-a");
const projectB = ProjectId.make("project-acme-b");

const baseModel: ModelSelection = {
  instanceId: agyInstance,
  model: "gemini-4-neon",
  options: [{ id: "effort", value: "medium" }],
};

function makeContext(
  overrides: Partial<SharedBackendEligibilityContext> = {},
): SharedBackendEligibilityContext {
  return {
    chatMode: "shared-backend",
    threadId: ThreadId.make("thread-main-1"),
    instanceId: agyInstance,
    driverKind: ProviderDriverKind.make("antigravity"),
    runtimeMode: "full-access",
    interactionMode: "agent",
    projectId: projectA,
    projectWorkspaceRoot: "/Users/me/acme-app",
    worktreePath: null,
    effectiveModelSelection: baseModel,
    neutralAnchorDir: "/Users/me/.solla/quick-chat",
    ...overrides,
  };
}

describe("SharedBackendEligibilityPolicy & SharedBackendTrustBoundary", () => {
  it("keeps Standard mode and non-supporting providers on dedicated sessions", () => {
    const standardDecision = evaluateSharedBackendEligibility(
      makeContext({ chatMode: "standard" }),
    );
    expect(standardDecision).toEqual({
      eligible: false,
      surface: "chat",
      reason: "chat_mode_standard",
    });

    // Extension providers (MCP provider bridges) are absent from the
    // capability table and stay dedicated.
    const extensionDecision = evaluateSharedBackendEligibility(
      makeContext({
        instanceId: claudeInstance,
        driverKind: ProviderDriverKind.make("mcpBridge"),
      }),
    );
    expect(extensionDecision).toEqual({
      eligible: false,
      surface: "chat",
      reason: "provider_unsupported",
    });
  });

  it("admits every built-in provider driver", () => {
    for (const driver of [
      "claudeAgent",
      "codex",
      "cursor",
      "grok",
      "opencode",
      "deepcode",
      "muse",
      "kimi",
    ] as const) {
      const decision = evaluateSharedBackendEligibility(
        makeContext({
          instanceId: claudeInstance,
          driverKind: ProviderDriverKind.make(driver),
        }),
      );
      expect(decision.eligible).toBe(true);
    }
  });

  it("routes eligible chats (main, side, delegated) and separates Vibe workers by lane when a policy admits them", () => {
    const permissive = {
      ...DEFAULT_SHARED_BACKEND_ELIGIBILITY_POLICY,
      allowSideChats: true,
      allowDelegatedChats: true,
      allowVibeWorkers: true,
    };
    const mainChat = evaluateSharedBackendEligibility(makeContext(), permissive);
    const sideChat = evaluateSharedBackendEligibility(
      makeContext({ threadId: ThreadId.make("thread-side-1"), isSideChat: true }),
      permissive,
    );
    const delegatedChat = evaluateSharedBackendEligibility(
      makeContext({
        threadId: ThreadId.make("delegation-worker:task-1"),
        isDelegatedChat: true,
      }),
      permissive,
    );
    const vibeWorker = evaluateSharedBackendEligibility(
      makeContext({ threadId: ThreadId.make("vibe-item:item-123:abcd") }),
      permissive,
    );

    expect(mainChat.eligible).toBe(true);
    expect(sideChat.eligible).toBe(true);
    expect(delegatedChat.eligible).toBe(true);
    expect(vibeWorker.eligible).toBe(true);
    if (
      !mainChat.eligible ||
      !sideChat.eligible ||
      !delegatedChat.eligible ||
      !vibeWorker.eligible
    ) {
      return;
    }

    // Main, side, and delegated chats in the same project/runtime share the interactive workspace pool.
    expect(mainChat.lane).toBe("interactive");
    expect(sideChat.lane).toBe("interactive");
    expect(delegatedChat.lane).toBe("interactive");
    expect(mainChat.poolKey.key).toBe(sideChat.poolKey.key);
    expect(mainChat.poolKey.key).toBe(delegatedChat.poolKey.key);

    // Vibe workers run in the background lane so they never co-locate with interactive chats.
    expect(vibeWorker.lane).toBe("background");
    expect(vibeWorker.poolKey.key).not.toBe(mainChat.poolKey.key);
  });

  it("keeps chats that need Solla's chat tools on dedicated sessions by default", () => {
    // Vibe Builders hand in work, side chats talk to their parent and delegated
    // workers report back, all through chat tools a pooled turn does not hold.
    for (const [overrides, surface] of [
      [{ threadId: ThreadId.make("vibe-item:item-123:abcd") }, "vibe-worker"],
      [{ threadId: ThreadId.make("thread-side-1"), isSideChat: true }, "side-chat"],
      [{ threadId: ThreadId.make("delegation-worker:task-1"), isDelegatedChat: true }, "delegated"],
    ] as const) {
      expect(evaluateSharedBackendEligibility(makeContext(overrides))).toMatchObject({
        eligible: false,
        surface,
        reason: "surface_disabled_by_policy",
      });
    }
    expect(evaluateSharedBackendEligibility(makeContext()).eligible).toBe(true);
  });

  it("fails closed for strictly isolated roles, approval-required mode, and model policy conflicts", () => {
    const cases: ReadonlyArray<readonly [Partial<SharedBackendEligibilityContext>, string]> = [
      [{ threadId: ThreadId.make("vibe-review:item-1") }, "isolated_vibe_reviewer"],
      [{ threadId: ThreadId.make("vibe-advisor:item-1") }, "isolated_vibe_advisor"],
      [{ threadId: ThreadId.make("vibe-release:rel-1") }, "isolated_vibe_release"],
      [{ threadId: ThreadId.make("vibe-deploy:rel-1") }, "isolated_vibe_deploy"],
      [{ threadId: ThreadId.make(ORCHESTRATOR_THREAD_ID) }, "isolated_orchestrator"],
      [{ threadId: ThreadId.make("agent-builder:1") }, "isolated_agent_builder"],
      [{ isVmAgent: true, vmAgentId: "agent-1" }, "isolated_vm_agent"],
      [{ runtimeMode: "approval-required" }, "runtime_mode_isolated"],
      [{ runtimeMode: "auto-accept-edits" }, "runtime_mode_isolated"],
      [
        {
          threadModelPolicy: {
            mode: "block",
            models: [{ instanceId: agyInstance, model: "gemini-4-neon" }],
          },
        },
        "model_policy_disallows_shared_model",
      ],
      [
        {
          threadModelPolicy: {
            mode: "allow",
            models: [{ instanceId: claudeInstance, model: "claude-sonnet-4-6" }],
          },
        },
        "model_policy_disallows_shared_model",
      ],
      [{ hasAttachments: true }, "attachments_require_dedicated_session"],
      [{ isStandaloneSlashCommand: true }, "standalone_slash_command"],
      [{ hasLiveSteerTarget: true }, "live_steer_requires_dedicated_session"],
      [{ hasPendingContextRecovery: true }, "pending_context_recovery"],
    ];

    for (const [override, expectedReason] of cases) {
      const decision = evaluateSharedBackendEligibility(makeContext(override));
      expect(decision.eligible).toBe(false);
      if (!decision.eligible) {
        expect(decision.reason).toBe(expectedReason);
      }
    }

    // Declarative policy opt-in: VM agents can opt in cleanly without changing pool manager code.
    const optedInVmAgent = evaluateSharedBackendEligibility(
      makeContext({ isVmAgent: true, vmAgentId: "agent-studio" }),
      { ...DEFAULT_SHARED_BACKEND_ELIGIBILITY_POLICY, allowVmAgents: true },
    );
    expect(optedInVmAgent.eligible).toBe(true);
    if (optedInVmAgent.eligible) {
      expect(optedInVmAgent.trustBoundary.key).toContain("domain=vm-agent:agent-studio");
    }
  });

  it("pools image turns only where the agent can open the saved image file", () => {
    const claude = {
      instanceId: claudeInstance,
      driverKind: ProviderDriverKind.make("claudeAgent"),
      effectiveModelSelection: { instanceId: claudeInstance, model: "claude-sonnet-4-6" },
    } satisfies Partial<SharedBackendEligibilityContext>;

    expect(
      evaluateSharedBackendEligibility(makeContext({ ...claude, hasAttachments: true })).eligible,
    ).toBe(true);
    expect(
      evaluateSharedBackendEligibility(
        makeContext({ ...claude, hasAttachments: true, hasUnreadableAttachments: true }),
      ),
    ).toMatchObject({ eligible: false, reason: "attachments_require_dedicated_session" });
    // Antigravity sends images natively, so its image turns stay dedicated.
    expect(evaluateSharedBackendEligibility(makeContext({ hasAttachments: true }))).toMatchObject({
      eligible: false,
      reason: "attachments_require_dedicated_session",
    });
  });

  it("shares ONE pool and stable anchorCwd across sibling threads in distinct Git worktrees", () => {
    const worktree1 = evaluateSharedBackendEligibility(
      makeContext({
        threadId: ThreadId.make("thread-wt-1"),
        worktreePath: "/Users/me/.solla/worktrees/acme-app/feature-alpha",
      }),
    );
    const worktree2 = evaluateSharedBackendEligibility(
      makeContext({
        threadId: ThreadId.make("thread-wt-2"),
        worktreePath: "/Users/me/.solla/worktrees/acme-app/feature-beta",
      }),
    );

    expect(worktree1.eligible).toBe(true);
    expect(worktree2.eligible).toBe(true);
    if (!worktree1.eligible || !worktree2.eligible) return;

    // Must NEVER shard by worktreePath or anchor inside an ephemeral worktree.
    expect(worktree1.trustBoundary.key).toBe(worktree2.trustBoundary.key);
    expect(worktree1.poolKey.key).toBe(worktree2.poolKey.key);
    expect(worktree1.trustBoundary.anchorCwd).toBe("/Users/me/acme-app");
    expect(worktree2.trustBoundary.anchorCwd).toBe("/Users/me/acme-app");
  });

  it("separates pools across incompatible trust boundaries (runtimeMode, project, model/effort)", () => {
    const base = evaluateSharedBackendEligibility(makeContext());
    const diffRuntime = evaluateSharedBackendEligibility(makeContext({ runtimeMode: "auto" }));
    const diffProject = evaluateSharedBackendEligibility(
      makeContext({ projectId: projectB, projectWorkspaceRoot: "/Users/me/other-app" }),
    );
    const diffEffort = evaluateSharedBackendEligibility(
      makeContext({
        effectiveModelSelection: {
          instanceId: agyInstance,
          model: "gemini-4-neon",
          options: [{ id: "effort", value: "high" }],
        },
      }),
    );

    expect(
      base.eligible && diffRuntime.eligible && diffProject.eligible && diffEffort.eligible,
    ).toBe(true);
    if (!base.eligible || !diffRuntime.eligible || !diffProject.eligible || !diffEffort.eligible) {
      return;
    }

    const keys = new Set([
      base.poolKey.key,
      diffRuntime.poolKey.key,
      diffProject.poolKey.key,
      diffEffort.poolKey.key,
    ]);
    expect(keys.size).toBe(4);
  });

  it("resolves effective shared model selection and concurrency overrides cleanly", () => {
    const settings = {
      sharedBackend: {
        ...DEFAULT_SERVER_SETTINGS.sharedBackend,
        maxActiveThreads: 6,
        instances: {
          [agyInstance]: {
            modelSelection: {
              instanceId: agyInstance,
              model: "gemini-4-neon",
              options: [{ id: "effort", value: "high" as const }],
            },
            maxActiveThreads: 10,
          },
        },
      },
    };

    expect(resolveEffectiveSharedConcurrency(settings, agyInstance)).toBe(10);
    expect(resolveEffectiveSharedConcurrency(settings, claudeInstance)).toBe(6);
    expect(
      resolveEffectiveSharedModelSelection(settings, agyInstance, {
        instanceId: agyInstance,
        model: "gemini-4-flash",
      }),
    ).toEqual({
      instanceId: agyInstance,
      model: "gemini-4-neon",
      options: [{ id: "effort", value: "high" }],
    });
  });
});
