import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  SharedBackendPoolId,
  ThreadId,
  type ModelCapabilities,
  type ModelSelection,
  type ServerProvider,
  type ServerSettings,
  type SharedBackendStatusSnapshot,
} from "@t3tools/contracts";
import { selectThreadSharedBackendState } from "@t3tools/client-runtime/state/shared-backend-selectors";
import { describe, expect, it } from "vite-plus/test";

import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { resolveProviderOptionDescriptors } from "../../lib/providerOptions";
import {
  buildComposerModelMenuActions,
  buildComposerProviderOptionMenuActions,
  buildSharedModelUpdateConfirmation,
  formatComposerModelPillBadge,
  parseComposerModelMenuEvent,
  resolveSharedBackendQueueBanner,
} from "./sharedBackendComposer";

const EFFORT_CAPS: ModelCapabilities = {
  optionDescriptors: [
    {
      id: "effort",
      label: "Reasoning",
      type: "select",
      options: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium", isDefault: true },
        { id: "high", label: "High" },
      ],
    },
  ],
};

function makeProvider(overrides: {
  readonly instanceId: string;
  readonly driver: string;
  readonly displayName?: string;
  readonly sharedBackend: boolean;
  readonly models: ReadonlyArray<{
    readonly slug: string;
    readonly name: string;
    readonly isDefault?: boolean;
  }>;
}): ServerProvider {
  return {
    driver: ProviderDriverKind.make(overrides.driver),
    instanceId: ProviderInstanceId.make(overrides.instanceId),
    displayName: overrides.displayName,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-15T12:00:00.000Z",
    models: overrides.models.map((model) => ({
      slug: model.slug,
      name: model.name,
      isCustom: false,
      isDefault: model.isDefault === true,
      capabilities: EFFORT_CAPS,
    })),
    runtimeCapabilities: {
      taskStop: false,
      textGeneration: true,
      threadRollback: false,
      threadFork: false,
      modelSwitchRequiresNewThread: false,
      sharedBackend: overrides.sharedBackend,
    },
    slashCommands: [],
    skills: [],
  };
}

const AGY_PROVIDER = makeProvider({
  instanceId: "antigravity",
  driver: "antigravity",
  displayName: "Antigravity",
  sharedBackend: true,
  models: [
    { slug: "gemini-pro", name: "Gemini Pro", isDefault: true },
    { slug: "gemini-flash", name: "Gemini Flash" },
  ],
});

const CLAUDE_PROVIDER = makeProvider({
  instanceId: "claudeAgent",
  driver: "claudeAgent",
  displayName: "Claude",
  sharedBackend: false,
  models: [
    { slug: "claude-sonnet", name: "Claude Sonnet", isDefault: true },
    { slug: "claude-opus", name: "Claude Opus" },
  ],
});

const PROVIDERS = [AGY_PROVIDER, CLAUDE_PROVIDER] as const;

const SERVER_CONFIG = {
  providers: PROVIDERS,
} as unknown as Parameters<typeof buildModelOptions>[0];

function makeSettings(overrides?: Partial<ServerSettings>): ServerSettings {
  return {
    ...DEFAULT_SERVER_SETTINGS,
    ...overrides,
  };
}

function makeSnapshot(
  overrides?: Partial<SharedBackendStatusSnapshot>,
): SharedBackendStatusSnapshot {
  return {
    chatMode: "shared-backend",
    pools: [
      {
        poolId: SharedBackendPoolId.make("pool-1"),
        instanceId: ProviderInstanceId.make("antigravity"),
        trustBoundaryKey: "interactive:chat:full-access:default:project-1",
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-pro",
        },
        state: "active",
        maxActiveThreads: 4,
        activeThreadIds: [ThreadId.make("t-1"), ThreadId.make("t-2")],
        queuedThreadIds: [],
        completedTurns: 5,
        contextTokens: 90_000,
        contextLimitTokens: 300_000,
        cacheHitRate: 0.85,
        anchorCwd: "/Users/me/acme",
        activeWorktreeCount: 2,
        startedAt: "2026-12-15T12:00:00.000Z",
        updatedAt: "2026-12-15T12:05:00.000Z",
        lastError: null,
      },
    ],
    threads: [],
    updatedAt: "2026-12-15T12:05:00.000Z",
    ...overrides,
  };
}

describe("mobile sharedBackendComposer", () => {
  describe("Standard Chat Mode parity", () => {
    it("returns null pill badge and exact Standard model & option menus", () => {
      const settings = makeSettings({ chatMode: "standard" });
      const current: ModelSelection = {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-pro",
      };
      const options = buildModelOptions(SERVER_CONFIG, current);
      const groups = groupByProvider(options);

      expect(
        formatComposerModelPillBadge({
          settings,
          snapshot: makeSnapshot(),
          provider: AGY_PROVIDER,
        }),
      ).toBeNull();
      expect(
        formatComposerModelPillBadge({
          settings,
          snapshot: makeSnapshot(),
          provider: CLAUDE_PROVIDER,
        }),
      ).toBeNull();

      const menuActions = buildComposerModelMenuActions({
        providerGroups: groups,
        providers: PROVIDERS,
        currentModelSelection: current,
        settings,
        snapshot: makeSnapshot(),
      });
      // Exact pre-Shared-Backend shape of the new-task composer menu.
      expect(menuActions).toEqual([
        {
          id: "provider:antigravity",
          title: "Antigravity",
          subtitle: "Gemini Pro",
          subactions: [
            { id: "model:antigravity:gemini-pro", title: "Gemini Pro", state: "on" },
            { id: "model:antigravity:gemini-flash", title: "Gemini Flash", state: undefined },
          ],
        },
        {
          id: "provider:claudeAgent",
          title: "Claude",
          subtitle: undefined,
          subactions: [
            { id: "model:claudeAgent:claude-sonnet", title: "Claude Sonnet", state: undefined },
            { id: "model:claudeAgent:claude-opus", title: "Claude Opus", state: undefined },
          ],
        },
      ]);

      // Exact pre-Shared-Backend shape of the thread composer menu, which
      // also disables models blocked by the chat's model restrictions.
      expect(
        buildComposerModelMenuActions({
          providerGroups: groups,
          providers: PROVIDERS,
          currentModelSelection: current,
          settings,
          snapshot: makeSnapshot(),
          isModelAllowed: (selection) => selection.model !== "claude-opus",
        }),
      ).toEqual([
        {
          id: "provider:antigravity",
          title: "Antigravity",
          subtitle: "Gemini Pro",
          subactions: [
            {
              id: "model:antigravity:gemini-pro",
              title: "Gemini Pro",
              attributes: { disabled: false },
              state: "on",
            },
            {
              id: "model:antigravity:gemini-flash",
              title: "Gemini Flash",
              attributes: { disabled: false },
              state: undefined,
            },
          ],
        },
        {
          id: "provider:claudeAgent",
          title: "Claude",
          subtitle: undefined,
          subactions: [
            {
              id: "model:claudeAgent:claude-sonnet",
              title: "Claude Sonnet",
              attributes: { disabled: false },
              state: undefined,
            },
            {
              id: "model:claudeAgent:claude-opus",
              title: "Claude Opus",
              attributes: { disabled: true },
              state: undefined,
            },
          ],
        },
      ]);

      const descriptors = resolveProviderOptionDescriptors({
        capabilities: EFFORT_CAPS,
        selections: undefined,
      });
      const optionActions = buildComposerProviderOptionMenuActions({
        descriptors,
        settings,
        provider: AGY_PROVIDER,
      });
      expect(optionActions[0]?.subtitle).toBe("Medium");
    });
  });

  describe("Shared Backend Chat Mode menus & badges", () => {
    const sharedSettings = makeSettings({
      chatMode: "shared-backend",
      sharedBackend: {
        ...DEFAULT_SERVER_SETTINGS.sharedBackend,
        maxActiveThreads: 4,
        instances: {
          [ProviderInstanceId.make("antigravity")]: {
            modelSelection: {
              instanceId: ProviderInstanceId.make("antigravity"),
              model: "gemini-flash",
            },
          },
        },
      },
    });

    it("formats compact pill badges for active, queued, rotating, error, idle, and dedicated providers", () => {
      expect(
        formatComposerModelPillBadge({
          settings: sharedSettings,
          snapshot: makeSnapshot(),
          provider: AGY_PROVIDER,
        }),
      ).toEqual({ text: "Shared · 2/4", tone: "accent" });

      expect(
        formatComposerModelPillBadge({
          settings: sharedSettings,
          snapshot: makeSnapshot({
            pools: [
              {
                ...makeSnapshot().pools[0]!,
                queuedThreadIds: [ThreadId.make("t-3")],
              },
            ],
          }),
          provider: AGY_PROVIDER,
        }),
      ).toEqual({ text: "Shared · 2/4 · +1q", tone: "warning" });

      expect(
        formatComposerModelPillBadge({
          settings: sharedSettings,
          snapshot: makeSnapshot({
            pools: [{ ...makeSnapshot().pools[0]!, state: "rotating" }],
          }),
          provider: AGY_PROVIDER,
        }),
      ).toEqual({ text: "Shared · Rotating", tone: "accent" });

      expect(
        formatComposerModelPillBadge({
          settings: sharedSettings,
          snapshot: makeSnapshot({
            pools: [{ ...makeSnapshot().pools[0]!, state: "error", lastError: "Crash" }],
          }),
          provider: AGY_PROVIDER,
        }),
      ).toEqual({ text: "Shared · Error", tone: "danger" });

      expect(
        formatComposerModelPillBadge({
          settings: sharedSettings,
          snapshot: makeSnapshot({ pools: [] }),
          provider: AGY_PROVIDER,
        }),
      ).toEqual({ text: "Shared · 0/4", tone: "accent" });

      expect(
        formatComposerModelPillBadge({
          settings: sharedSettings,
          snapshot: makeSnapshot(),
          provider: CLAUDE_PROVIDER,
        }),
      ).toEqual({ text: "Dedicated", tone: "neutral" });
    });

    it("builds quick-switch & pool-scoped model menus for supporting providers and Dedicated menus for others", () => {
      const currentOnClaude: ModelSelection = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet",
      };
      const options = buildModelOptions(SERVER_CONFIG, currentOnClaude);
      const groups = groupByProvider(options);

      const menuActions = buildComposerModelMenuActions({
        providerGroups: groups,
        providers: PROVIDERS,
        currentModelSelection: currentOnClaude,
        settings: sharedSettings,
        snapshot: makeSnapshot(),
      });

      const agyMenu = menuActions.find((entry) => entry.id === "provider:antigravity");
      expect(agyMenu?.subtitle).toBe("Gemini Flash · 2/4 active");
      expect(agyMenu?.subactions?.[0]).toMatchObject({
        id: "shared-provider:antigravity",
        title: "Use Antigravity Shared Backend",
        subtitle: "Gemini Flash",
      });
      expect(agyMenu?.subactions?.slice(1).map((a) => ({ id: a.id, state: a.state }))).toEqual([
        { id: "shared-model:antigravity:gemini-pro", state: undefined },
        { id: "shared-model:antigravity:gemini-flash", state: "on" },
      ]);
      // Android's native menu drops a third level, so every action must be a
      // leaf no deeper than provider -> item.
      for (const group of menuActions) {
        for (const action of group.subactions ?? []) {
          expect(action.subactions).toBeUndefined();
          expect(parseComposerModelMenuEvent(action.id ?? "")).not.toBeNull();
        }
      }

      const claudeMenu = menuActions.find((entry) => entry.id === "provider:claudeAgent");
      expect(claudeMenu?.subtitle).toBe("Claude Sonnet · Dedicated");
      expect(claudeMenu?.subactions?.[0]).toMatchObject({
        id: "model:claudeAgent:claude-sonnet",
        subtitle: "Dedicated session",
        state: "on",
      });
    });

    it("labels provider option menus as pool-scoped only for supporting providers", () => {
      const descriptors = resolveProviderOptionDescriptors({
        capabilities: EFFORT_CAPS,
        selections: [{ id: "effort", value: "high" }],
      });

      const sharedOptions = buildComposerProviderOptionMenuActions({
        descriptors,
        settings: sharedSettings,
        provider: AGY_PROVIDER,
      });
      expect(sharedOptions[0]?.subtitle).toBe("High · Shared (all chats)");

      const dedicatedOptions = buildComposerProviderOptionMenuActions({
        descriptors,
        settings: sharedSettings,
        provider: CLAUDE_PROVIDER,
      });
      expect(dedicatedOptions[0]?.subtitle).toBe("High");
    });

    it("parses model menu events and builds pool-scoped confirmation copy with policy conflict warnings", () => {
      expect(parseComposerModelMenuEvent("model-restrictions")).toEqual({
        kind: "model-restrictions",
      });
      expect(parseComposerModelMenuEvent("shared-provider:antigravity")).toEqual({
        kind: "switch-shared-provider",
        instanceId: ProviderInstanceId.make("antigravity"),
      });
      expect(parseComposerModelMenuEvent("shared-model:antigravity:gemini-pro")).toEqual({
        kind: "change-shared-model",
        modelKey: "antigravity:gemini-pro",
      });
      expect(parseComposerModelMenuEvent("model:claudeAgent:claude-opus")).toEqual({
        kind: "select-model",
        modelKey: "claudeAgent:claude-opus",
      });
      expect(parseComposerModelMenuEvent("unknown")).toBeNull();

      const confirmation = buildSharedModelUpdateConfirmation({
        providerLabel: "Antigravity",
        nextModelLabel: "Gemini Pro",
        nextSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-pro",
        },
        threadModelPolicies: {
          "thread-1": {
            mode: "block",
            models: [
              {
                instanceId: ProviderInstanceId.make("antigravity"),
                model: "gemini-pro",
              },
            ],
          },
        },
      });
      expect(confirmation.title).toContain("Antigravity Shared Backend");
      expect(confirmation.message).toContain("all chats using Antigravity");
      expect(confirmation.message).toContain("1 chat has model restrictions");
    });
  });

  describe("Queue & draining presentation", () => {
    it("surfaces honest queued position and draining banners with Cancel enabled, and stays quiet while active", () => {
      const snapshot = makeSnapshot({
        threads: [
          {
            threadId: ThreadId.make("t-queued"),
            poolId: SharedBackendPoolId.make("pool-1"),
            instanceId: ProviderInstanceId.make("antigravity"),
            phase: "queued",
            queuePosition: 2,
            queueDepth: 3,
            workingDirectory: "/Users/me/.worktrees/feature-a",
            worktreePath: "/Users/me/.worktrees/feature-a",
            branch: "feature/a",
          },
          {
            threadId: ThreadId.make("t-draining"),
            poolId: SharedBackendPoolId.make("pool-1"),
            instanceId: ProviderInstanceId.make("antigravity"),
            phase: "draining",
            queuePosition: null,
            queueDepth: 0,
          },
          {
            threadId: ThreadId.make("t-active"),
            poolId: SharedBackendPoolId.make("pool-1"),
            instanceId: ProviderInstanceId.make("antigravity"),
            phase: "active",
            queuePosition: null,
            queueDepth: 0,
            workingDirectory: "/Users/me/.worktrees/feature-b",
            worktreePath: "/Users/me/.worktrees/feature-b",
            branch: "feature/b",
          },
        ],
      });

      const queuedState = selectThreadSharedBackendState(snapshot, "t-queued");
      expect(queuedState?.worktreePath).toBe("/Users/me/.worktrees/feature-a");
      expect(resolveSharedBackendQueueBanner(queuedState)).toEqual({
        phase: "queued",
        label: "Queued #2 of 3 on Shared Backend",
        tone: "warning",
        showCancel: true,
      });

      const drainingState = selectThreadSharedBackendState(snapshot, "t-draining");
      expect(resolveSharedBackendQueueBanner(drainingState)).toEqual({
        phase: "draining",
        label: "Draining on Shared Backend",
        tone: "neutral",
        showCancel: true,
      });

      const activeState = selectThreadSharedBackendState(snapshot, "t-active");
      expect(resolveSharedBackendQueueBanner(activeState)).toBeNull();
      expect(resolveSharedBackendQueueBanner(null)).toBeNull();
    });
  });
});
