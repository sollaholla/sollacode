// @vitest-environment happy-dom
// Exercises AgentMessagesRow's React lifecycle (useFocusEffect, AppState,
// shared controller cache, per-agent busy/error isolation, and unmount guard)
// without starting a simulator, matching useRemoteBrowserStream.test.jsx.
import { EnvironmentId, VmAgentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  appStateListeners: new Set(),
  focusCleanups: [],
  environments: [],
  loadOverview: vi.fn(),
  saveLocalAgent: vi.fn(),
  saveRemoteAgent: vi.fn(),
  connectBridge: vi.fn(),
}));

vi.mock("@react-navigation/native", () => ({
  useFocusEffect: (effect) => {
    useEffect(() => {
      const cleanup = effect();
      if (typeof cleanup === "function") {
        mocks.focusCleanups.push(cleanup);
        return () => {
          cleanup();
        };
      }
      return undefined;
    }, [effect]);
  },
}));

vi.mock("react-native", () => ({
  AppState: {
    addEventListener: (_type, listener) => {
      mocks.appStateListeners.add(listener);
      return {
        remove: () => {
          mocks.appStateListeners.delete(listener);
        },
      };
    },
  },
  Switch: (props) => (
    <input
      type="checkbox"
      role="switch"
      aria-label={props.accessibilityLabel}
      data-ios-bg={props.ios_backgroundColor ?? ""}
      data-track-false={props.trackColor?.false ?? ""}
      data-track-true={props.trackColor?.true ?? ""}
      disabled={props.disabled}
      checked={Boolean(props.value)}
      onChange={() => props.onValueChange?.(!props.value)}
    />
  ),
  View: (props) => <div>{props.children}</div>,
  useColorScheme: () => "dark",
}));

vi.mock("../../components/AppSymbol", () => ({
  SymbolView: (props) => <span data-symbol={props.name} data-tint={props.tintColor} />,
}));
vi.mock("../../components/AppText", () => ({
  AppText: (props) => (
    <span role={props.accessibilityRole} data-live={props.accessibilityLiveRegion ?? ""}>
      {props.children}
    </span>
  ),
}));
vi.mock("../../lib/useThemeColor", () => ({
  useThemeColor: (token) => {
    if (token === "--color-switch-active") return "#d9a93a";
    if (token === "--color-switch-track") return "#6b6b74";
    return "#98989f";
  },
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: mocks.environments }),
}));
vi.mock("../../state/vmAgents", () => ({
  vmAgentEnvironment: {
    messagesOverview: "messagesOverview",
    messagesSetAgent: "messagesSetAgent",
    messagesSetRemoteAgent: "messagesSetRemoteAgent",
    messagesConnect: "messagesConnect",
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd) => {
    switch (cmd) {
      case "messagesOverview":
        return mocks.loadOverview;
      case "messagesSetAgent":
        return mocks.saveLocalAgent;
      case "messagesSetRemoteAgent":
        return mocks.saveRemoteAgent;
      case "messagesConnect":
        return mocks.connectBridge;
      default:
        throw new Error(`Unexpected command ${cmd}`);
    }
  },
}));

import { AgentMessagesRow } from "./AgentMessagesRow";
import { mobileAgentMessagesController, resolveMobileMessagesMacIds } from "./mobileAgentMessages";

const macPrimary = EnvironmentId.make("mac-primary");
const macSecondary = EnvironmentId.make("mac-secondary");
const pcEnvId = EnvironmentId.make("pc-1");
const nova = { vmAgentId: VmAgentId.make("agent-a"), name: "Nova" };
const vesper = { vmAgentId: VmAgentId.make("agent-b"), name: "Vesper" };

function makeOverview(overrides = {}) {
  return {
    host: {
      supported: true,
      read: "granted",
      send: "granted",
      detail: null,
      listening: true,
    },
    bridge: {
      connected: true,
      rules: "",
      updatedAt: null,
    },
    agents: [
      {
        vmAgentId: nova.vmAgentId,
        enabled: true,
        noteToSelf: true,
        contacts: [],
        updatedAt: "2026-10-01T00:00:00Z",
      },
    ],
    ...overrides,
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

let container;
let root;

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mobileAgentMessagesController.reset();
  mocks.appStateListeners.clear();
  mocks.focusCleanups.length = 0;
  mocks.environments = [
    {
      environmentId: pcEnvId,
      sharedThrough: null,
      connection: { phase: "connected" },
      serverConfig: { environment: { platform: { os: "win32" } } },
    },
    {
      environmentId: macSecondary,
      sharedThrough: "Studio PC",
      connection: { phase: "connected" },
      serverConfig: { environment: { platform: { os: "darwin" } } },
    },
    {
      environmentId: macPrimary,
      sharedThrough: null,
      connection: { phase: "connected" },
      serverConfig: { environment: { platform: { os: "darwin" } } },
    },
  ];
  mocks.loadOverview.mockResolvedValue({ _tag: "Success", value: makeOverview() });
  mocks.saveLocalAgent.mockImplementation(async ({ input }) => ({
    _tag: "Success",
    value: makeOverview({
      agents: [
        {
          vmAgentId: input.vmAgentId,
          enabled: input.enabled,
          noteToSelf: input.noteToSelf,
          contacts: input.contacts,
          updatedAt: "2026-10-01T00:01:00Z",
        },
      ],
    }),
  }));
  mocks.saveRemoteAgent.mockResolvedValue({ _tag: "Success", value: makeOverview() });
  mocks.connectBridge.mockResolvedValue({ _tag: "Success", value: makeOverview() });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("resolveMobileMessagesMacIds", () => {
  it("always prioritizes direct Macs ahead of relayed Macs regardless of array index", () => {
    expect(resolveMobileMessagesMacIds(mocks.environments)).toEqual([macPrimary, macSecondary]);
    expect(resolveMobileMessagesMacIds([mocks.environments[1], mocks.environments[2]])).toEqual([
      macPrimary,
      macSecondary,
    ]);
  });
});

describe("AgentMessagesRow", () => {
  it("renders immediately from shared cache, refreshes on AppState active, and cleans up listeners on unmount", async () => {
    act(() => root.render(<AgentMessagesRow environmentId={macPrimary} agent={nova} />));
    await flushMicrotasks();

    const switchEl = container.querySelector('input[role="switch"]');
    expect(switchEl).not.toBeNull();
    expect(switchEl?.getAttribute("aria-label")).toBe("Messages for Nova");
    expect(switchEl?.getAttribute("data-track-true")).toBe("#d9a93a");
    expect(switchEl?.getAttribute("data-ios-bg")).toBe("#6b6b74");
    expect(switchEl?.checked).toBe(true);
    expect(mocks.loadOverview).toHaveBeenCalledTimes(1);
    expect(mocks.appStateListeners.size).toBe(1);

    // Foregrounding the app triggers a fresh overview load.
    act(() => {
      for (const listener of mocks.appStateListeners) {
        listener("active");
      }
    });
    await flushMicrotasks();
    expect(mocks.loadOverview).toHaveBeenCalledTimes(2);

    // Unmounting removes the AppState subscription cleanly.
    act(() => root.unmount());
    expect(mocks.appStateListeners.size).toBe(0);

    // Re-mounting renders immediately from shared cache without waiting for the RPC round-trip.
    mocks.loadOverview.mockReturnValueOnce(new Promise(() => undefined));
    root = createRoot(container);
    act(() => root.render(<AgentMessagesRow environmentId={macPrimary} agent={nova} />));
    expect(container.querySelector('input[role="switch"]')?.checked).toBe(true);
  });

  it("isolates per-agent busy and error states and guards state updates after unmount", async () => {
    const pendingSave = deferred();
    mocks.saveLocalAgent.mockReturnValueOnce(pendingSave.promise);

    act(() => root.render(<AgentMessagesRow environmentId={macPrimary} agent={nova} />));
    await flushMicrotasks();

    const novaSwitch = container.querySelector('input[role="switch"]');
    act(() => {
      novaSwitch.click();
    });
    expect(novaSwitch.disabled).toBe(true);

    // Switching to Vesper while Nova's save is pending keeps Vesper interactive and error-free.
    act(() => root.render(<AgentMessagesRow environmentId={macPrimary} agent={vesper} />));
    const vesperSwitch = container.querySelector('input[role="switch"]');
    expect(vesperSwitch.disabled).toBe(false);

    // Unmount before Nova's failure resolves: mountedRef prevents any post-unmount state errors.
    act(() => root.unmount());
    pendingSave.resolve({ _tag: "Failure", cause: Cause.fail(new Error("Bridge denied")) });
    await flushMicrotasks();

    // Remount and trigger an error containing a raw email -> redacted in [role="alert"] and isolated to Nova.
    mocks.saveLocalAgent.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(new Error("teammate@example.com is already assigned to Nova.")),
    });
    root = createRoot(container);
    act(() => root.render(<AgentMessagesRow environmentId={macPrimary} agent={nova} />));
    await flushMicrotasks();
    act(() => {
      container.querySelector('input[role="switch"]').click();
    });
    await flushMicrotasks();
    const alertEl = container.querySelector('[role="alert"]');
    expect(alertEl?.textContent).toContain("is already assigned to Nova.");
    expect(alertEl?.textContent).not.toContain("teammate@example.com");
    expect(alertEl?.getAttribute("data-live")).toBe("polite");

    act(() => root.render(<AgentMessagesRow environmentId={macPrimary} agent={vesper} />));
    expect(container.textContent).not.toContain("is already assigned to Nova.");
  });
});
