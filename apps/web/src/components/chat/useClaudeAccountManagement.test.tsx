// @vitest-environment happy-dom
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderAccountSwitchState,
  type ServerProvider,
} from "@t3tools/contracts";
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
    updateSettings: "updateSettings",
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
    mocks.persistUpdateSettings.mockResolvedValue({ _tag: "Success", value: undefined });
    const beginProviderAccountSwitch = vi.fn(async () => undefined);
    const clearProviderAccountSwitchState = vi.fn();
    const onAccountAddedAndSignedIn = vi.fn();
    let controller!: ReturnType<typeof useClaudeAccountManagement>;

    function Harness(props: {
      readonly environmentId: EnvironmentId;
      readonly providerStatuses: ReadonlyArray<ServerProvider>;
      readonly providerAccountSwitch: ProviderAccountSwitchState | null;
    }) {
      const loginRef = useRef<PendingClaudeAccountLogin | null>(null);
      controller = useClaudeAccountManagement({
        environmentId: props.environmentId,
        settings: { providerInstances: {} },
        providerStatuses: props.providerStatuses,
        providerAccountSwitch: props.providerAccountSwitch,
        newClaudeAccountLoginRef: loginRef,
        beginProviderAccountSwitch,
        clearProviderAccountSwitchState,
        onAccountAddedAndSignedIn,
        activeModel: "claude-sonnet-4-6",
      });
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
      expect(controller.addClaudeAccount()).toBe(true);
      expect(controller.addClaudeAccount()).toBe(false);
    });

    expect(mocks.persistUpdateSettings).toHaveBeenCalledTimes(1);
    const call = mocks.persistUpdateSettings.mock.calls[0]?.[0] as {
      environmentId: EnvironmentId;
      input: { patch: { providerInstances: Record<string, unknown> } };
    };
    expect(call.environmentId).toBe(ENV_MAC);
    const createdInstanceId = Object.keys(
      call.input.patch.providerInstances,
    )[0] as ProviderInstanceId;
    expect(createdInstanceId).toBeTruthy();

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
    expect(onAccountAddedAndSignedIn).toHaveBeenCalledWith(createdInstanceId, "claude-sonnet-4-6");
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
        settings: { providerInstances: {} },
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
    expect(controller.addedClaudeAccountId).not.toBeNull();

    await act(async () => {
      root.render(<Harness environmentId={ENV_WIN} />);
    });
    expect(controller.addedClaudeAccountId).toBeNull();

    // Start a fresh add on ENV_WIN, then fail the stale ENV_MAC persist.
    const winPromise = new Promise(() => undefined);
    mocks.persistUpdateSettings.mockReturnValueOnce(winPromise);
    await act(async () => {
      controller.addClaudeAccount();
    });
    const winAddedId = controller.addedClaudeAccountId;
    expect(winAddedId).not.toBeNull();

    await act(async () => {
      resolvePersist({ _tag: "Failure" });
    });
    // The stale ENV_MAC failure must not clear ENV_WIN's in-flight add.
    expect(controller.addedClaudeAccountId).toBe(winAddedId);
  });
});
