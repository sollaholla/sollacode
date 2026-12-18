// @vitest-environment happy-dom
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderAccountSwitchState,
  type ServerProvider,
} from "@t3tools/contracts";
import type { PreparedConnection } from "@t3tools/client-runtime/connection/model";
import * as Option from "effect/Option";
import { StrictMode, act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useProviderSignInRequestStore } from "../../providerSignInRequestStore";
import {
  useChatProviderAccountSwitch,
  type ChatProviderAccountSwitchController,
  type PendingClaudeAccountLogin,
} from "./useChatProviderAccountSwitch";

const commandMocks = vi.hoisted(() => ({
  preparedConnection: vi.fn(
    (_environmentId: EnvironmentId): Option.Option<PreparedConnection> => Option.none(),
  ),
  start: vi.fn(),
  get: vi.fn(),
  openLink: vi.fn(),
  submitCode: vi.fn(),
  cancel: vi.fn(),
  toastAdd: vi.fn(),
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    startProviderAccountSwitch: "startProviderAccountSwitch",
    getProviderAccountSwitch: "getProviderAccountSwitch",
    openProviderAccountSwitchAuthLink: "openProviderAccountSwitchAuthLink",
    submitProviderAccountSwitchCode: "submitProviderAccountSwitchCode",
    cancelProviderAccountSwitch: "cancelProviderAccountSwitch",
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (token: string) => {
    switch (token) {
      case "startProviderAccountSwitch":
        return commandMocks.start;
      case "getProviderAccountSwitch":
        return commandMocks.get;
      case "openProviderAccountSwitchAuthLink":
        return commandMocks.openLink;
      case "submitProviderAccountSwitchCode":
        return commandMocks.submitCode;
      case "cancelProviderAccountSwitch":
        return commandMocks.cancel;
      default:
        throw new Error(`Unexpected atom command: ${token}`);
    }
  },
}));

vi.mock("../../state/session", () => ({
  usePreparedConnection: commandMocks.preparedConnection,
}));

vi.mock("../ui/toast", () => ({
  toastManager: {
    add: commandMocks.toastAdd,
  },
}));

const ENV_MAC = EnvironmentId.make("env-mac");
const ENV_WIN = EnvironmentId.make("env-win");
const CLAUDE_ID = ProviderInstanceId.make("claudeAgent");
const CODEX_ID = ProviderInstanceId.make("codex");

const macProviders: ReadonlyArray<ServerProvider> = [
  {
    instanceId: CLAUDE_ID,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated", email: "mac@example.com" },
    checkedAt: "2026-11-11T15:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  },
  {
    instanceId: CODEX_ID,
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated", email: "mac@example.com" },
    checkedAt: "2026-11-11T15:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  },
];

function makeSwitchState(
  instanceId: ProviderInstanceId,
  overrides: Partial<ProviderAccountSwitchState> = {},
): ProviderAccountSwitchState {
  return {
    id: "switch-1",
    instanceId,
    driver:
      instanceId === CLAUDE_ID
        ? ProviderDriverKind.make("claudeAgent")
        : ProviderDriverKind.make("codex"),
    status: "waiting_for_authentication",
    message: null,
    authUrl: "https://example.com/auth",
    previousAccountLabel: null,
    currentAccountLabel: null,
    startedAt: "2026-11-11T15:00:00.000Z",
    updatedAt: "2026-11-11T15:00:00.000Z",
    ...overrides,
  };
}

describe("useChatProviderAccountSwitch", () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: ChatProviderAccountSwitchController | null = null;

  beforeEach(() => {
    commandMocks.preparedConnection.mockReset().mockReturnValue(Option.none());
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.clearAllMocks();
    commandMocks.get.mockResolvedValue({ _tag: "Success", value: null });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    latest = null;
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  function Harness(props: { readonly environmentId: EnvironmentId }) {
    const newClaudeAccountLoginRef = useRef<PendingClaudeAccountLogin | null>(null);
    latest = useChatProviderAccountSwitch({
      environmentId: props.environmentId,
      providerStatuses: macProviders,
      activeProviderStatus: macProviders[0]!,
      newClaudeAccountLoginRef,
    });
    return null;
  }

  it("dispatches account switch commands to the active environmentId", async () => {
    const switchState = makeSwitchState(CODEX_ID, { status: "waiting_for_code" });
    commandMocks.get.mockImplementation(async (arg: { input: { switchId?: string } }) => ({
      _tag: "Success",
      value: arg.input.switchId === switchState.id ? switchState : null,
    }));
    commandMocks.start.mockResolvedValue({ _tag: "Success", value: switchState });
    commandMocks.submitCode.mockResolvedValue({
      _tag: "Success",
      value: { ...switchState, status: "refreshing_account" },
    });
    commandMocks.openLink.mockResolvedValue({ _tag: "Success", value: undefined });

    await act(async () => {
      root.render(<Harness environmentId={ENV_MAC} />);
    });

    await act(async () => {
      await latest!.beginProviderAccountSwitch(CODEX_ID);
    });
    expect(commandMocks.start).toHaveBeenCalledWith({
      environmentId: ENV_MAC,
      input: { instanceId: CODEX_ID, intent: "sign-in" },
    });
    expect(latest!.providerAccountSwitch).toEqual(switchState);

    await act(async () => {
      latest!.openProviderAuthenticationLink();
    });
    expect(commandMocks.openLink).toHaveBeenCalledWith({
      environmentId: ENV_MAC,
      input: { instanceId: CODEX_ID, switchId: "switch-1" },
    });

    let submitted = false;
    await act(async () => {
      submitted = await latest!.submitActiveProviderAuthenticationCode("123456");
    });
    expect(submitted).toBe(true);
    expect(commandMocks.submitCode).toHaveBeenCalledWith({
      environmentId: ENV_MAC,
      input: { instanceId: CODEX_ID, switchId: "switch-1", code: "123456" },
    });
  });

  it.each(["relay", "ssh"] as const)(
    "opens the authentication URL locally or on the host and submits code through the %s target",
    async (mode) => {
      const flow = makeSwitchState(CLAUDE_ID, { status: "waiting_for_code", intent: "sign-in" });
      commandMocks.start.mockResolvedValue({ _tag: "Success", value: flow });
      commandMocks.get.mockImplementation(async ({ input }) => ({
        _tag: "Success",
        value: input.switchId === flow.id ? flow : null,
      }));
      commandMocks.openLink.mockResolvedValue({ _tag: "Success", value: flow });
      commandMocks.submitCode.mockResolvedValue({ _tag: "Success", value: flow });
      commandMocks.preparedConnection.mockImplementation((environmentId) => {
        const label = "Studio";
        const httpBaseUrl = "http://localhost:4000";
        const socketUrl = "ws://localhost:4000/ws";
        const base = { environmentId, label };
        return Option.some({
          ...base,
          httpBaseUrl,
          socketUrl,
          httpAuthorization: null,
          target:
            environmentId === ENV_MAC
              ? { ...base, _tag: "PrimaryConnectionTarget", httpBaseUrl, wsBaseUrl: socketUrl }
              : mode === "ssh"
                ? { ...base, _tag: "SshConnectionTarget", connectionId: "ssh-studio" }
                : {
                    ...base,
                    _tag: "RelayConnectionTarget",
                    viaEnvironmentId: ENV_MAC,
                    viaLabel: "Studio Mac",
                    viaHttpBaseUrl: httpBaseUrl,
                    viaConnectionId: null,
                  },
        });
      });
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      try {
        await act(async () => root.render(<Harness environmentId={ENV_MAC} />));
        expect(latest!.providerAuthOpensHere).toBe(false);
        await act(async () => root.render(<Harness environmentId={ENV_WIN} />));
        await act(async () => latest!.beginProviderAccountSwitch(CLAUDE_ID));
        expect(latest!.providerAuthOpensHere).toBe(true);
        expect(commandMocks.preparedConnection).toHaveBeenLastCalledWith(ENV_WIN);
        await act(async () => {
          latest!.openProviderAuthenticationLinkHere();
          latest!.openProviderAuthenticationLink();
          await latest!.submitActiveProviderAuthenticationCode("browser-code");
        });
        expect(open).toHaveBeenCalledWith(flow.authUrl, "_blank", "noopener,noreferrer");
        const input = { instanceId: CLAUDE_ID, switchId: flow.id };
        expect(commandMocks.openLink).toHaveBeenCalledWith({ environmentId: ENV_WIN, input });
        expect(commandMocks.submitCode).toHaveBeenCalledWith({
          environmentId: ENV_WIN,
          input: { ...input, code: "browser-code" },
        });
      } finally {
        open.mockRestore();
      }
    },
  );

  it("chooses an account for expired Claude login and retries a failed first sign-in safely", async () => {
    const failed = makeSwitchState(CLAUDE_ID, { status: "failed", intent: "sign-in" });
    commandMocks.start.mockResolvedValue({ _tag: "Success", value: failed });
    await act(async () => root.render(<Harness environmentId={ENV_WIN} />));
    await act(async () => latest!.requestProviderAccountSwitch(CLAUDE_ID, "choose"));
    expect(latest!.pendingProviderAccountAction).toEqual({
      instanceId: CLAUDE_ID,
      surface: "claude",
    });
    expect(commandMocks.start).not.toHaveBeenCalled();
    await act(async () => {
      latest!.clearPendingProviderAccountSwitch();
      await latest!.beginProviderAccountSwitch(CLAUDE_ID);
    });
    await act(async () => latest!.retryProviderAccountSwitch());
    expect(latest!.pendingProviderAccountAction).toBeNull();
    expect(commandMocks.start).toHaveBeenCalledTimes(2);
    for (const [arg] of commandMocks.start.mock.calls) {
      expect(arg).toEqual({
        environmentId: ENV_WIN,
        input: { instanceId: CLAUDE_ID, intent: "sign-in" },
      });
    }
  });

  it("does not poll the previous switch ID on the newly selected environment", async () => {
    const flow = makeSwitchState(CODEX_ID);
    commandMocks.start.mockResolvedValue({ _tag: "Success", value: flow });
    commandMocks.get.mockImplementation(async (arg: { input: { switchId?: string } }) => ({
      _tag: "Success",
      value: arg.input.switchId === flow.id ? flow : null,
    }));
    await act(async () => root.render(<Harness environmentId={ENV_MAC} />));
    await act(async () => latest!.beginProviderAccountSwitch(CODEX_ID));

    commandMocks.get.mockClear();
    await act(async () => root.render(<Harness environmentId={ENV_WIN} />));
    expect(latest!.providerAccountSwitch).toBeNull();
    expect(commandMocks.get).not.toHaveBeenCalledWith({
      environmentId: ENV_WIN,
      input: { instanceId: CODEX_ID, switchId: flow.id },
    });
  });

  it("resets per-environment switch state and ignores stale in-flight completions when environmentId changes", async () => {
    let resolveStart!: (value: unknown) => void;
    commandMocks.start.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
    );

    await act(async () => {
      root.render(<Harness environmentId={ENV_MAC} />);
    });

    // Stage a pending confirmation on ENV_MAC and start an in-flight RPC on ENV_MAC.
    await act(async () => {
      latest!.requestProviderAccountSwitch(CODEX_ID);
    });
    expect(latest!.pendingProviderAccountAction).toEqual({
      instanceId: CODEX_ID,
      surface: "confirmation",
    });

    let inFlightPromise!: Promise<void>;
    await act(async () => {
      inFlightPromise = latest!.beginProviderAccountSwitch(CLAUDE_ID);
    });

    // Switch the view in-place to ENV_WIN before the ENV_MAC RPC resolves.
    await act(async () => {
      root.render(<Harness environmentId={ENV_WIN} />);
    });
    expect(latest!.pendingProviderAccountAction).toBeNull();
    expect(latest!.providerAccountSwitch).toBeNull();

    // Now the stale ENV_MAC RPC resolves — it must NOT leak into ENV_WIN.
    await act(async () => {
      resolveStart({ _tag: "Success", value: makeSwitchState(CLAUDE_ID) });
      await inFlightPromise;
    });
    expect(latest!.providerAccountSwitch).toBeNull();
    expect(commandMocks.toastAdd).not.toHaveBeenCalled();
  });

  it("retains effect-initiated sign-in results under React StrictMode when environmentId is unchanged", async () => {
    let resolveStart!: (value: unknown) => void;
    commandMocks.start.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
    );
    const flow = makeSwitchState(CODEX_ID);
    commandMocks.get.mockResolvedValue({ _tag: "Success", value: flow });
    useProviderSignInRequestStore.getState().request({
      environmentId: ENV_MAC,
      instanceId: CODEX_ID,
      driver: "codex",
      displayName: "Codex",
      command: "codex login",
      supportsAccountSwitch: true,
    });
    const signedOutCodex: ServerProvider = {
      ...macProviders[1]!,
      auth: { status: "unauthenticated" },
    };
    function StrictHarness() {
      const ref = useRef<PendingClaudeAccountLogin | null>(null);
      latest = useChatProviderAccountSwitch({
        environmentId: ENV_MAC,
        providerStatuses: [signedOutCodex],
        activeProviderStatus: signedOutCodex,
        newClaudeAccountLoginRef: ref,
      });
      return null;
    }

    await act(async () => {
      root.render(
        <StrictMode>
          <StrictHarness />
        </StrictMode>,
      );
    });
    expect(commandMocks.start).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveStart({ _tag: "Success", value: flow });
    });
    expect(latest!.providerAccountSwitch?.id).toBe(flow.id);
  });
});
