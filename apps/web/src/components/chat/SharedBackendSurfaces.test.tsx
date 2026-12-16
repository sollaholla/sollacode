// @vitest-environment happy-dom

import type { ThreadSharedBackendState } from "@t3tools/client-runtime/state/shared-backend-selectors";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  ProviderDriverKind,
  ProviderInstanceId,
  SharedBackendPoolId,
  ThreadId,
  type ServerProvider,
  type SharedBackendStatusSnapshot,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

const headerFixture = vi.hoisted(() => ({
  chatMode: "shared-backend" as "standard" | "shared-backend",
  maxActiveThreads: 4,
  snapshot: null as SharedBackendStatusSnapshot | null,
  providers: [] as ServerProvider[],
  setChatMode: vi.fn(async () => ({ _tag: "Success" })),
  setConcurrency: vi.fn(async () => ({ _tag: "Success" })),
  rotatePool: vi.fn(async () => ({ _tag: "Success" })),
  stopPool: vi.fn(async () => ({ _tag: "Success" })),
  setInstanceModel: vi.fn(async () => ({ _tag: "Success" })),
  threadPolicies: {} as Record<
    string,
    {
      mode: "all" | "allow" | "block";
      models: Array<{ instanceId: ProviderInstanceId; model: string }>;
    }
  >,
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children, ...rest }: { to?: string; children?: React.ReactNode }) => (
    <a href={to ?? "#"} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) => {
    if (atom === "configAtom") {
      return {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          chatMode: headerFixture.chatMode,
          sharedBackend: {
            ...DEFAULT_SERVER_SETTINGS.sharedBackend,
            maxActiveThreads: headerFixture.maxActiveThreads,
          },
          threadModelPolicies: headerFixture.threadPolicies,
        },
        providers: headerFixture.providers,
      };
    }
    if (atom === "providersAtom") {
      return headerFixture.providers;
    }
    return null;
  },
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    configValueAtom: () => "configAtom",
    providersValueAtom: () => "providersAtom",
  },
}));

vi.mock("../../state/sharedBackend", () => ({
  useSharedBackendSnapshot: () => headerFixture.snapshot,
  useSharedBackendCommands: () => ({
    setChatMode: headerFixture.setChatMode,
    setConcurrency: headerFixture.setConcurrency,
    rotatePool: headerFixture.rotatePool,
    stopPool: headerFixture.stopPool,
    setInstanceModel: headerFixture.setInstanceModel,
  }),
}));

vi.mock("../../hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useSettings")>()),
  useEnvironmentSettings: () => ({
    ...DEFAULT_UNIFIED_SETTINGS,
    chatMode: headerFixture.chatMode,
    sharedBackend: {
      ...DEFAULT_SERVER_SETTINGS.sharedBackend,
      maxActiveThreads: headerFixture.maxActiveThreads,
    },
    threadModelPolicies: headerFixture.threadPolicies,
  }),
}));

vi.mock("../../state/entities", () => ({
  useThreadShells: () => [],
}));

vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => EnvironmentId.make("env-1"),
}));

vi.mock("../settings/ModelPolicyEditor", () => ({
  ModelPolicyEditor: () => <div data-testid="model-policy-editor" />,
  useSaveModelPolicy: () => vi.fn(),
}));

import { type AppModelOption } from "../../modelSelection";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { Menu, MenuPopup } from "../ui/menu";
import { ContextWindowMeter } from "./ContextWindowMeter";
import { SharedBackendHeaderControl } from "./SharedBackendHeaderControl";
import { SharedBackendQueueChip } from "./SharedBackendQueueChip";
import { ThreadModelPolicyDialog } from "./ThreadModelPolicyDialog";
import { TraitsMenuContent, TraitsPicker } from "./TraitsPicker";
import { ComposerFooter } from "./composer/ComposerFooter";

const ENV_ID = EnvironmentId.make("env-1");
const AGY_ID = ProviderInstanceId.make("antigravity");
const NOW = IsoDateTime.make("2026-12-15T12:00:00.000Z");

const agyProvider: ServerProvider = {
  instanceId: AGY_ID,
  driver: ProviderDriverKind.make("antigravity"),
  displayName: "Antigravity",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: NOW,
  runtimeCapabilities: {
    taskStop: true,
    textGeneration: true,
    threadRollback: true,
    threadFork: false,
    modelSwitchRequiresNewThread: false,
    sharedBackend: true,
  },
  models: [
    {
      slug: "gemini-4-neon",
      name: "Gemini 4 Neon",
      shortName: "Neon",
      isDefault: true,
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Effort",
            type: "select",
            options: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High", isDefault: true },
            ],
          },
        ],
      },
    },
  ],
  slashCommands: [],
  skills: [],
};

describe("Shared Backend UI surfaces (Queue, Context Meter, Traits, Header, Footer, Model Policy)", () => {
  it("renders honest queued status in SharedBackendQueueChip and fires cancel", () => {
    const onCancel = vi.fn();
    const state: ThreadSharedBackendState = {
      threadId: ThreadId.make("thread-1"),
      poolId: SharedBackendPoolId.make("pool-1"),
      instanceId: AGY_ID,
      phase: "queued",
      queuePosition: 2,
      queueDepth: 3,
      poolState: "active",
      poolAnchorCwd: "/Users/me/acme",
      poolActiveWorktreeCount: 2,
      workingDirectory: "/Users/me/acme-wt-2",
      worktreePath: "/Users/me/acme-wt-2",
      branch: "feat/demo",
      statusLabel: "Queued #2 of 3 on Shared Backend",
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(<SharedBackendQueueChip state={state} onCancel={onCancel} />);
    });

    expect(container.textContent).toContain("Queued #2 of 3 for Shared Backend");
    expect(container.innerHTML).not.toContain("animate-spin");

    const cancelButton = container.querySelector(
      '[data-shared-backend-queue-cancel="true"]',
    ) as HTMLButtonElement;
    act(() => {
      cancelButton.click();
    });
    expect(onCancel).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
    container.remove();
  });

  it("adapts ContextWindowMeter to Shared Backend Context with rotation threshold and Rotate button", async () => {
    const onRotatePool = vi.fn();
    const markup = renderToStaticMarkup(
      <ContextWindowMeter
        usage={null}
        configurableAutoCompaction={true}
        autoCompactionThresholdPercentage={80}
        onAutoCompactionThresholdChange={() => undefined}
        sharedBackendContext={{
          contextTokens: 120_000,
          contextLimitTokens: 300_000,
          rotationThresholdTokens: 300_000,
          poolState: "active",
          activeWorktreeCount: 3,
          cacheHitRate: 0.88,
          onRotatePool,
        }}
      />,
    );

    expect(markup).toContain('data-shared-backend-context-meter="true"');
    expect(markup).toContain('aria-label="Shared Backend context 40% used"');
  });

  it("keeps the Standard Codex traits trigger width and only widens it for the pool badge", () => {
    const codex = ProviderDriverKind.make("codex");
    const traitsTriggerClass = (markup: string) =>
      /<[^>]*data-chat-composer-traits-picker="true"[^>]*>/u.exec(markup)?.[0] ?? "";
    const standardTrigger = traitsTriggerClass(
      renderToStaticMarkup(
        <TraitsPicker
          provider={codex}
          instanceId={AGY_ID}
          models={agyProvider.models}
          model="gemini-4-neon"
          prompt=""
          onPromptChange={() => undefined}
          modelOptions={[{ id: "effort", value: "high" }]}
          onModelOptionsChange={() => undefined}
        />,
      ),
    );
    expect(standardTrigger).toContain("max-w-40");
    expect(standardTrigger).toContain("sm:max-w-48");
    expect(standardTrigger).not.toContain("max-w-44");
    expect(standardTrigger).not.toContain("data-shared-backend-traits");

    const sharedTrigger = traitsTriggerClass(
      renderToStaticMarkup(
        <TraitsPicker
          provider={codex}
          instanceId={AGY_ID}
          models={agyProvider.models}
          model="gemini-4-neon"
          prompt=""
          onPromptChange={() => undefined}
          modelOptions={[{ id: "effort", value: "high" }]}
          onModelOptionsChange={() => undefined}
          sharedBackendScope={{ providerDisplayName: "Codex", onUpdateSharedOptions: vi.fn() }}
        />,
      ),
    );
    expect(sharedTrigger).toContain("max-w-44");
    expect(sharedTrigger).toContain("sm:max-w-52");
  });

  it("renders pool-scoped badge and banner on TraitsPicker in Shared Backend mode", () => {
    const onUpdateSharedOptions = vi.fn();
    const pickerMarkup = renderToStaticMarkup(
      <TraitsPicker
        provider={agyProvider.driver}
        instanceId={AGY_ID}
        models={agyProvider.models}
        model="gemini-4-neon"
        prompt=""
        onPromptChange={() => undefined}
        modelOptions={[{ id: "effort", value: "high" }]}
        onModelOptionsChange={() => undefined}
        sharedBackendScope={{
          providerDisplayName: "Antigravity",
          onUpdateSharedOptions,
        }}
      />,
    );

    expect(pickerMarkup).toContain('data-shared-backend-traits="true"');
    expect(pickerMarkup).toContain("Pool");

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <Menu open>
          <MenuPopup>
            <TraitsMenuContent
              provider={agyProvider.driver}
              instanceId={AGY_ID}
              models={agyProvider.models}
              model="gemini-4-neon"
              prompt=""
              onPromptChange={() => undefined}
              modelOptions={[{ id: "effort", value: "high" }]}
              onModelOptionsChange={() => undefined}
              sharedBackendScope={{
                providerDisplayName: "Antigravity",
                onUpdateSharedOptions,
              }}
            />
          </MenuPopup>
        </Menu>,
      );
    });

    expect(document.body.textContent).toContain("Shared Backend pool option");
    expect(document.body.textContent).toContain("Applies to all chats using Antigravity");

    act(() => root.unmount());
    container.remove();
  });

  it("hides SharedBackendHeaderControl in Standard mode and shows multi-worktree pool status & controls in Shared Backend mode", async () => {
    headerFixture.providers = [agyProvider];
    headerFixture.chatMode = "standard";
    headerFixture.snapshot = null;

    const standardMarkup = renderToStaticMarkup(
      <SharedBackendHeaderControl environmentId={ENV_ID} />,
    );
    expect(standardMarkup).toBe("");

    headerFixture.chatMode = "shared-backend";
    headerFixture.maxActiveThreads = 4;
    headerFixture.snapshot = {
      chatMode: "shared-backend",
      updatedAt: NOW,
      pools: [
        {
          poolId: SharedBackendPoolId.make("pool-agy"),
          instanceId: AGY_ID,
          trustBoundaryKey: "default",
          modelSelection: { instanceId: AGY_ID, model: "gemini-4-neon" },
          state: "active",
          maxActiveThreads: 4,
          activeThreadIds: [ThreadId.make("t1"), ThreadId.make("t2")],
          queuedThreadIds: [ThreadId.make("t3")],
          completedTurns: 6,
          contextTokens: 90_000,
          contextLimitTokens: 300_000,
          cacheHitRate: 0.91,
          anchorCwd: "/Users/me/acme",
          activeWorktreeCount: 2,
          startedAt: NOW,
          updatedAt: NOW,
          lastError: null,
        },
      ],
      threads: [
        {
          threadId: ThreadId.make("t1"),
          poolId: SharedBackendPoolId.make("pool-agy"),
          instanceId: AGY_ID,
          phase: "active",
          queuePosition: null,
          queueDepth: 1,
          workingDirectory: "/Users/me/acme-wt-a",
          worktreePath: "/Users/me/acme-wt-a",
          branch: "feat/alpha",
        },
        {
          threadId: ThreadId.make("t2"),
          poolId: SharedBackendPoolId.make("pool-agy"),
          instanceId: AGY_ID,
          phase: "active",
          queuePosition: null,
          queueDepth: 1,
          workingDirectory: "/Users/me/acme-wt-b",
          worktreePath: "/Users/me/acme-wt-b",
          branch: "feat/beta",
        },
      ],
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(<SharedBackendHeaderControl environmentId={ENV_ID} />);
    });

    const trigger = container.querySelector(
      '[data-shared-backend-header-control="true"]',
    ) as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    expect(trigger.textContent).toContain("Shared · 2/4 · +1q");

    await act(async () => {
      trigger.click();
    });

    expect(document.body.textContent).toContain("Multi-worktree pool · 2 worktrees");
    expect(document.body.textContent).toContain("feat/alpha");
    expect(document.body.textContent).toContain("feat/beta");

    const switchStandardButton = document.body.querySelector(
      '[data-shared-backend-switch-standard="true"]',
    ) as HTMLButtonElement;
    expect(switchStandardButton).not.toBeNull();
    await act(async () => {
      switchStandardButton.click();
    });
    expect(headerFixture.setChatMode).toHaveBeenCalledWith("standard");

    act(() => root.unmount());
    container.remove();
  });

  it("surfaces a conflict warning in ThreadModelPolicyDialog when a policy blocks the shared model", () => {
    headerFixture.providers = [agyProvider];
    headerFixture.chatMode = "shared-backend";
    headerFixture.threadPolicies = {
      "thread-1": {
        mode: "block",
        models: [{ instanceId: AGY_ID, model: "gemini-4-neon" }],
      },
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <ThreadModelPolicyDialog
          environmentId={ENV_ID}
          threadId={ThreadId.make("thread-1")}
          open={true}
          onOpenChange={() => undefined}
        />,
      );
    });

    const alert = document.body.querySelector('[data-shared-backend-policy-conflict="true"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain("Shared Backend model conflict");
    expect(alert?.textContent).toContain("Antigravity (Gemini 4 Neon)");

    act(() => root.unmount());
    container.remove();
  });

  it("passes sharedBackend config and sharedBackendContext cleanly through ComposerFooter", () => {
    const entries = deriveProviderInstanceEntries([agyProvider]);
    const modelOptionsByInstance = new Map<ProviderInstanceId, ReadonlyArray<AppModelOption>>([
      [
        AGY_ID,
        [{ slug: "gemini-4-neon", name: "Gemini 4 Neon", shortName: "Neon", isCustom: false }],
      ],
    ]);
    const baseFooterProps = {
      isComposerCollapsedMobile: false,
      activePendingApproval: null,
      respondingRequestIds: [],
      onRespondToApproval: async () => undefined,
      composerFooterLayoutMode: "full" as const,
      hasPendingComposerCard: false,
      pendingUserInputsCount: 0,
      showMobilePendingAnswerActions: false,
      canOpenProviderModelPicker: true,
      activeThreadProviderDisplayName: "Antigravity",
      selectedInstanceId: AGY_ID,
      selectedModelForPickerWithCustomFallback: "gemini-4-neon",
      lockedProvider: null,
      lockedContinuationGroupKey: null,
      providerInstanceEntries: entries,
      keybindings: [],
      modelOptionsByInstance,
      terminalOpen: false,
      isComposerModelPickerOpen: false,
      noProviderAvailable: false,
      selectedProviderEntry: entries[0],
      modelPickerIconClassName: undefined,
      onModelPickerOpenChange: () => undefined,
      getModelDisabledReason: () => null,
      isServerThread: true,
      activeThreadId: ThreadId.make("thread-1"),
      onOpenModelRestrictions: () => undefined,
      onProviderModelSelect: () => undefined,
      onSwitchProviderAccount: () => undefined,
      showPlanSidebarToggle: false,
      interactionMode: "default" as const,
      planSidebarLabel: "Tasks",
      planSidebarOpen: false,
      runtimeMode: "full-access" as const,
      showInteractionModeToggle: false,
      providerTraitsMenuContent: null,
      providerTraitsPicker: null,
      setInteractionMode: () => undefined,
      togglePlanSidebar: () => undefined,
      handleRuntimeModeChange: () => undefined,
      activeContextWindow: null,
      activeThreadSupportsConfigurableAutoCompaction: false,
      autoCompactionThresholdPercentage: 80,
      onAutoCompactionThresholdChange: () => undefined,
      isInterruptible: false,
      isComposerPrimaryActionsCompact: false,
      idleCompactionTokens: null,
      idleCompactionKept: false,
      isMobileViewport: false,
      isSendBusy: false,
      isConnecting: false,
      setIdleCompactionKept: () => undefined,
      providerStatuses: [agyProvider],
      activeProviderAccountSwitch: null,
      pendingPrimaryAction: null,
      sendWhileRunning: false,
      showPlanFollowUpPrompt: false,
      currentEditorHasText: false,
      effectiveSendDisabledReason: null,
      isEnvironmentUnavailable: false,
      unavailableReason: null,
      isPreparingWorktree: false,
      hasCurrentSendableContent: false,
      canSendEmptyResume: false,
      pushToTalkStatus: null,
      pushToTalkDisabled: true,
      pushToTalkDisabledReason: null,
      pushToTalkAutoSend: false,
      settingsUpdateLabel: null,
      isApplyingSettings: false,
      isInterrupting: false,
      hasQueuedSendNow: false,
      isPromotingQueued: false,
      onPushToTalkToggle: () => undefined,
      onEmptyResumeClick: () => undefined,
      onApplySettings: () => undefined,
      onRevertSettings: () => undefined,
      onPromoteQueued: () => undefined,
      selectedModel: "gemini-4-neon",
      onSignInProviderAccount: () => undefined,
      onAddProviderAccount: async () => false,
      onRemoveProviderAccount: () => undefined,
      onShowProviderAccountSwitch: () => undefined,
      environmentId: ENV_ID,
      onPreviousActivePendingUserInputQuestion: () => undefined,
      handleInterruptPrimaryAction: () => undefined,
      handleImplementPlanInNewThreadPrimaryAction: () => undefined,
    };

    const standardHtml = renderToStaticMarkup(<ComposerFooter {...baseFooterProps} />);
    expect(standardHtml).not.toContain('data-shared-backend-trigger-badge="true"');
    expect(standardHtml).not.toContain('data-shared-backend-context-meter="true"');

    const sharedHtml = renderToStaticMarkup(
      <ComposerFooter
        {...baseFooterProps}
        sharedBackendPickerConfig={{
          environmentId: ENV_ID,
          settings: {
            chatMode: "shared-backend",
            sharedBackend: DEFAULT_SERVER_SETTINGS.sharedBackend,
          },
          snapshot: null,
          onUpdateInstanceModel: () => undefined,
        }}
        sharedBackendContext={{
          contextTokens: 60_000,
          contextLimitTokens: 300_000,
          rotationThresholdTokens: 300_000,
          poolState: "active",
          activeWorktreeCount: 2,
          cacheHitRate: 0.8,
          onRotatePool: () => undefined,
        }}
      />,
    );
    expect(sharedHtml).toContain('data-shared-backend-trigger-badge="true"');
    expect(sharedHtml).toContain("Shared · 0/4");
    expect(sharedHtml).toContain('data-shared-backend-context-meter="true"');
  });
});
