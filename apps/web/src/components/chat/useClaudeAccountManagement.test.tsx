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

import type { PendingClaudeAccountLogin } from "./useChatProviderAccountSwitch";
import { useClaudeAccountManagement } from "./useClaudeAccountManagement";

const mocks = vi.hoisted(() => ({
  persistUpdateSettings: vi.fn(),
  updateEnvironmentSettings: vi.fn(),
}));

vi.mock("~/state/server", () => ({
  serverEnvironment: {
    createClaudeAccount: "createClaudeAccount",
  },
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: () => mocks.persistUpdateSettings,
}));

vi.mock("../../hooks/useSettings", () => ({
  useUpdateEnvironmentSettings: () => mocks.updateEnvironmentSettings,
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
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("persists a new Claude account to the target environmentId, begins login, and selects it on success", async () => {
    mocks.persistUpdateSettings.mockResolvedValue({
      _tag: "Success",
      value: { instanceId: CLAUDE_2 },
    });
    const beginProviderAccountSwitch = vi.fn(async () => undefined);
    const clearProviderAccountSwitchState = vi.fn();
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
      const newClaudeAccountLoginRef = useRef<PendingClaudeAccountLogin | null>(null);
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
          clearProviderAccountSwitchState,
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
        clearProviderAccountSwitchState: vi.fn(),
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
  it.each([false, true])(
    "waits for the cancelled Claude account's removal receipt (accepted: %s)",
    async (accepted) => {
      let acknowledge!: (removed: boolean) => void;
      mocks.updateEnvironmentSettings.mockReturnValueOnce(
        new Promise((resolve) => {
          acknowledge = resolve;
        }),
      );
      const clear = vi.fn();
      const cancelled: ProviderAccountSwitchState = {
        id: "cancelled-account",
        instanceId: CLAUDE_2,
        driver: ProviderDriverKind.make("claudeAgent"),
        intent: "sign-in",
        status: "cancelled",
        message: null,
        authUrl: null,
        previousAccountLabel: null,
        currentAccountLabel: null,
        startedAt: "2026-11-11T15:00:00.000Z",
        updatedAt: "2026-11-11T15:00:01.000Z",
      };
      const pending = {
        environmentId: ENV_MAC,
        instanceId: CLAUDE_2,
        preferredModel: null,
        target: undefined,
      };
      const newClaudeAccountLoginRef = { current: null as PendingClaudeAccountLogin | null };
      const begin = vi.fn(async () => undefined);
      function Harness(props: { providerAccountSwitch: ProviderAccountSwitchState | null }) {
        useClaudeAccountManagement({
          environmentId: ENV_MAC,
          providerStatuses: [baseClaude, addedClaude],
          providerAccountSwitch: props.providerAccountSwitch,
          newClaudeAccountLoginRef,
          beginProviderAccountSwitch: begin,
          clearProviderAccountSwitchState: clear,
        });
        return null;
      }
      await act(async () => root.render(<Harness providerAccountSwitch={null} />));
      newClaudeAccountLoginRef.current = pending;
      await act(async () => root.render(<Harness providerAccountSwitch={cancelled} />));
      expect(mocks.updateEnvironmentSettings).toHaveBeenCalledOnce();
      expect(mocks.updateEnvironmentSettings).toHaveBeenCalledWith({
        providerInstanceChanges: { [CLAUDE_2]: null },
      });
      expect(clear).not.toHaveBeenCalled();
      await act(async () => acknowledge(accepted));
      if (accepted) expect(clear).toHaveBeenCalledWith(cancelled.id);
      else expect(clear).not.toHaveBeenCalled();
    },
  );
});
