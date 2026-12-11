// @vitest-environment happy-dom
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderAccountSwitchState,
  type ServerProvider,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { DraftId } from "../../composerDraftStore";
import { useChatViewProviderAccountActions } from "../chatView/useChatViewProviderAccountActions";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  useChatProviderAccountSwitch,
  type PendingClaudeAccountLogin,
} from "./useChatProviderAccountSwitch";
import { useClaudeAccountManagement } from "./useClaudeAccountManagement";

const mocks = vi.hoisted(() => ({
  persistUpdateSettings: vi.fn(),
  start: vi.fn(),
  get: vi.fn(),
  toastAdd: vi.fn(),
  updateEnvironmentSettings: vi.fn(),
}));

vi.mock("~/state/server", () => ({
  serverEnvironment: {
    createClaudeAccount: "createClaudeAccount",
    startProviderAccountSwitch: "start",
    getProviderAccountSwitch: "get",
  },
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: string) =>
    command === "start" ? mocks.start : command === "get" ? mocks.get : mocks.persistUpdateSettings,
}));

vi.mock("../../hooks/useSettings", () => ({
  getClientSettings: () => ({ providerModelPreferences: {}, favorites: [] }),
  applyClientSettingsPatch: vi.fn(),
  useUpdateEnvironmentSettings: () => mocks.updateEnvironmentSettings,
}));

vi.mock("../../state/session", () => ({
  usePreparedConnection: () => ({ _tag: "None" }),
}));
vi.mock("../ui/toast", () => ({
  toastManager: { add: mocks.toastAdd },
}));

const ENV_MAC = EnvironmentId.make("env-mac");
const ENV_WIN = EnvironmentId.make("env-win");
const CLAUDE_1 = ProviderInstanceId.make("claudeAgent");
const CLAUDE_2 = ProviderInstanceId.make("claudeAgent_2");

const baseClaude: ServerProvider = {
  instanceId: CLAUDE_1,
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", email: "work@example.com" },
  checkedAt: "2026-11-11T15:00:00.000Z",
  models: [{ slug: "claude-sonnet-4-6", name: "Sonnet 4.6", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
};

const addedClaude: ServerProvider = {
  ...baseClaude,
  instanceId: CLAUDE_2,
  displayName: "Claude 2",
  auth: { status: "unauthenticated" },
  models: [
    { slug: "claude-sonnet-4-6", name: "Sonnet 4.6", isCustom: false, capabilities: null },
    {
      slug: "claude-opus-4-6",
      name: "Opus 4.6",
      isCustom: false,
      isDefault: true,
      capabilities: null,
    },
  ],
};

describe("useClaudeAccountManagement", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.clearAllMocks();
    mocks.get.mockResolvedValue({ _tag: "Success", value: null });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("persists a new Claude account to the target environmentId, begins login, and selects it on success", async () => {
    mocks.persistUpdateSettings.mockResolvedValue({
      _tag: "Success",
      value: { instanceId: CLAUDE_2 },
    });
    const newClaudeAccountLoginRef = { current: null as PendingClaudeAccountLogin | null };
    const beginProviderAccountSwitch = vi.fn(async () => {
      if (newClaudeAccountLoginRef.current)
        newClaudeAccountLoginRef.current.switchId = "switch-new";
    });
    const setComposerDraftModelSelection = vi.fn();
    const setPendingServerThreadEnvMode = vi.fn();
    const setPendingServerThreadBranch = vi.fn();
    const scheduleComposerFocus = vi.fn();
    const composerDraftTarget = DraftId.make("draft");
    const activeThread = {
      id: "thread",
      modelSelection: { instanceId: CLAUDE_1, model: "claude-sonnet-4-6" },
    };
    let controller!: ReturnType<typeof useChatViewProviderAccountActions>;

    function Harness(props: {
      readonly environmentId: EnvironmentId;
      readonly providerStatuses: ReadonlyArray<ServerProvider>;
      readonly providerAccountSwitch: ProviderAccountSwitchState | null;
    }) {
      const composerRef = useRef(null);
      type Inputs = Parameters<typeof useChatViewProviderAccountActions>;
      controller = useChatViewProviderAccountActions(
        {
          environmentId: props.environmentId,
          providerStatuses: props.providerStatuses,
          newClaudeAccountLoginRef,
          activeThread,
          composerRef,
          composerDraftTarget,
          settings: DEFAULT_UNIFIED_SETTINGS,
          primaryServerSettings: DEFAULT_UNIFIED_SETTINGS,
          lockedProvider: null,
          setComposerDraftModelSelection,
          setPendingServerThreadEnvMode,
          setPendingServerThreadBranch,
        } as unknown as Inputs[0],
        {
          providerAccountSwitch: props.providerAccountSwitch,
          beginProviderAccountSwitch,
          providerTasks: [],
        } as unknown as Inputs[1],
        {
          scheduleComposerFocus,
          canOverrideServerThreadEnvMode: false,
        } as unknown as Inputs[2],
        { sendAutomatedConversationTurn: vi.fn() },
      );
      return null;
    }

    await act(async () => {
      root.render(
        <Harness
          environmentId={ENV_MAC}
          providerStatuses={[baseClaude]}
          providerAccountSwitch={null}
        />,
      );
    });

    await act(async () => {
      expect(await controller.addClaudeAccount({ preferredModel: "claude-opus-4-6" })).toBe(true);
      expect(await controller.addClaudeAccount()).toBe(false);
    });

    expect(mocks.persistUpdateSettings).toHaveBeenCalledTimes(1);
    expect(mocks.persistUpdateSettings).toHaveBeenCalledWith({ environmentId: ENV_MAC, input: {} });
    const createdInstanceId = CLAUDE_2;

    // Server publishes the new instance -> login starts directly without confirmation.
    const createdProvider: ServerProvider = { ...addedClaude, instanceId: createdInstanceId };
    await act(async () => {
      root.render(
        <Harness
          environmentId={ENV_MAC}
          providerStatuses={[baseClaude, createdProvider]}
          providerAccountSwitch={null}
        />,
      );
    });
    expect(beginProviderAccountSwitch).toHaveBeenCalledWith(createdInstanceId);

    // Login succeeds -> selects the new account with matching activeModel.
    await act(async () => {
      root.render(
        <Harness
          environmentId={ENV_MAC}
          providerStatuses={[
            baseClaude,
            { ...createdProvider, auth: { status: "authenticated", email: "second@example.com" } },
          ]}
          providerAccountSwitch={{
            id: "switch-new",
            instanceId: createdInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
            status: "succeeded",
            message: null,
            authUrl: null,
            previousAccountLabel: null,
            currentAccountLabel: "second@example.com",
            startedAt: "2026-11-11T15:00:00.000Z",
            updatedAt: "2026-11-11T15:00:01.000Z",
          }}
        />,
      );
    });
    expect(setComposerDraftModelSelection).toHaveBeenCalledWith(
      composerDraftTarget,
      expect.objectContaining({ instanceId: createdInstanceId, model: "claude-opus-4-6" }),
      { replaceOptions: true },
    );
  });

  it("ignores stale persist failures after environmentId changes", async () => {
    let resolvePersist!: (value: unknown) => void;
    mocks.persistUpdateSettings.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePersist = resolve;
        }),
    );
    let controller!: ReturnType<typeof useClaudeAccountManagement>;

    function Harness(props: { readonly environmentId: EnvironmentId }) {
      const loginRef = useRef<PendingClaudeAccountLogin | null>(null);
      controller = useClaudeAccountManagement({
        environmentId: props.environmentId,
        providerStatuses: [baseClaude],
        providerAccountSwitch: null,
        newClaudeAccountLoginRef: loginRef,
        beginProviderAccountSwitch: vi.fn(async () => undefined),
        onAccountAddedAndSignedIn: vi.fn(),
      });
      return null;
    }

    await act(async () => {
      root.render(<Harness environmentId={ENV_MAC} />);
    });
    await act(async () => {
      controller.addClaudeAccount();
    });
    expect(controller.addedClaudeAccountId).toBeNull();

    await act(async () => {
      root.render(<Harness environmentId={ENV_WIN} />);
    });
    expect(controller.addedClaudeAccountId).toBeNull();

    // Start a fresh add on ENV_WIN, then fail the stale ENV_MAC persist.
    const winPromise = new Promise(() => undefined);
    mocks.persistUpdateSettings.mockReturnValueOnce(winPromise);
    await act(async () => {
      void controller.addClaudeAccount();
    });

    await act(async () => {
      resolvePersist({ _tag: "Failure" });
    });
    // The stale ENV_MAC failure must not clear ENV_WIN's in-flight add.
    expect(await controller.addClaudeAccount()).toBe(false);
  });
  it.each(["remove", "keep", "stage", "dismiss", "navigate"] as const)(
    "settles first login after the switch overlay is gone (%s)",
    async (outcome) => {
      vi.useFakeTimers();
      const cancelled = outcome === "remove" || outcome === "keep";
      let acknowledge!: (removed: boolean) => void;
      mocks.updateEnvironmentSettings.mockReturnValueOnce(
        new Promise((resolve) => {
          acknowledge = resolve;
        }),
      );
      mocks.persistUpdateSettings.mockResolvedValue({
        _tag: "Success",
        value: { instanceId: CLAUDE_2 },
      });
      const terminal: ProviderAccountSwitchState = {
        id: "first-login",
        instanceId: CLAUDE_2,
        driver: ProviderDriverKind.make("claudeAgent"),
        intent: "sign-in",
        status: cancelled ? "cancelled" : "succeeded",
        message: null,
        authUrl: null,
        previousAccountLabel: null,
        currentAccountLabel: null,
        startedAt: "2026-11-11T15:00:00.000Z",
        updatedAt: "2026-11-11T15:00:01.000Z",
      };
      mocks.start.mockResolvedValue({ _tag: "Success", value: terminal });
      const stage = vi.fn();
      let controller!: ReturnType<typeof useClaudeAccountManagement<"reviewer">>;
      let accountSwitch!: ReturnType<typeof useChatProviderAccountSwitch>;
      function Harness({ scopeKey, modelsReady }: { scopeKey: string; modelsReady: boolean }) {
        const login = useRef<PendingClaudeAccountLogin<"reviewer"> | null>(null);
        const providerStatuses = [
          baseClaude,
          {
            ...addedClaude,
            models: modelsReady ? addedClaude.models : [],
          },
        ];
        accountSwitch = useChatProviderAccountSwitch({
          environmentId: ENV_MAC,
          providerStatuses,
          activeProviderStatus: null,
          discoverOtherClaudeAccounts: false,
          newClaudeAccountLoginRef: login,
        });
        controller = useClaudeAccountManagement({
          environmentId: ENV_MAC,
          scopeKey,
          providerStatuses,
          providerAccountSwitch: accountSwitch.providerAccountSwitch,
          newClaudeAccountLoginRef: login,
          beginProviderAccountSwitch: accountSwitch.beginProviderAccountSwitch,
          onAccountAddedAndSignedIn: stage,
        });
        return null;
      }
      await act(async () => root.render(<Harness scopeKey="original" modelsReady={false} />));
      await act(async () => {
        expect(
          await controller.addClaudeAccount({
            target: "reviewer",
            preferredModel: "claude-sonnet-4-6",
          }),
        ).toBe(true);
      });
      expect(accountSwitch.providerAccountSwitch?.id).toBe(terminal.id);
      if (outcome === "dismiss") {
        await act(async () => accountSwitch.dismissProviderAccountSwitch());
      }
      await act(async () => vi.advanceTimersByTimeAsync(1_500));
      expect(accountSwitch.providerAccountSwitch).toBeNull();
      expect(stage).not.toHaveBeenCalled();
      expect(mocks.toastAdd).not.toHaveBeenCalled();
      if (cancelled) {
        expect(mocks.updateEnvironmentSettings).toHaveBeenCalledExactlyOnceWith(
          { providerInstanceChanges: { [CLAUDE_2]: null } },
          { reportFailure: false },
        );
        await act(async () => acknowledge(outcome === "remove"));
        if (outcome === "keep") {
          expect(mocks.toastAdd).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              description: expect.stringContaining("Use Remove"),
            }),
          );
        } else {
          expect(mocks.toastAdd).not.toHaveBeenCalled();
        }
        return;
      }
      const scope = outcome === "navigate" ? "next" : "original";
      if (outcome === "navigate") {
        await act(async () => root.render(<Harness scopeKey={scope} modelsReady={false} />));
      }
      await act(async () => root.render(<Harness scopeKey={scope} modelsReady />));
      await act(async () => root.render(<Harness scopeKey={scope} modelsReady />));
      if (outcome === "navigate") expect(stage).not.toHaveBeenCalled();
      else expect(stage).toHaveBeenCalledExactlyOnceWith(CLAUDE_2, "claude-sonnet-4-6", "reviewer");
    },
  );
});
