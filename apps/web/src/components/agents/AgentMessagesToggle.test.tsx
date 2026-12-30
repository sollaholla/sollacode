// @vitest-environment happy-dom

import { EnvironmentId, VmAgentId, type MessagesOverview, type VmAgent } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  macs: [] as Array<{ environmentId: EnvironmentId; label: string; primary: boolean }>,
  environments: [] as Array<{ environmentId: EnvironmentId; connection: { phase: string } }>,
  loadOverview: vi.fn(),
  saveLocalAgent: vi.fn(),
  saveRemoteAgent: vi.fn(),
  connectBridge: vi.fn(),
  toastAdd: vi.fn(),
}));

vi.mock("~/components/settings/messagesHost", () => ({
  useMessagesMacs: () => mocks.macs,
}));
vi.mock("~/state/environments", () => ({
  useEnvironments: () => ({ environments: mocks.environments }),
}));
vi.mock("~/components/ui/toast", () => ({
  stackedThreadToast: (input: unknown) => input,
  toastManager: { add: (...args: unknown[]) => mocks.toastAdd(...args) },
}));
vi.mock("~/state/vmAgents", () => ({
  vmAgentEnvironment: {
    messagesOverview: "messagesOverview",
    messagesSetAgent: "messagesSetAgent",
    messagesSetRemoteAgent: "messagesSetRemoteAgent",
    messagesConnect: "messagesConnect",
  },
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (cmd: string) => {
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

import { webAgentMessagesController } from "../../state/agentMessagesStore";
import { AgentMessagesToggle } from "./AgentMessagesToggle";

const macEnvId = EnvironmentId.make("mac-1");
const pcEnvId = EnvironmentId.make("pc-1");
const nova = { vmAgentId: VmAgentId.make("agent-1"), name: "Nova" } as unknown as VmAgent;
const vesper = { vmAgentId: VmAgentId.make("agent-2"), name: "Vesper" } as unknown as VmAgent;

function makeOverview(overrides: Partial<MessagesOverview> = {}): MessagesOverview {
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
        contacts: [
          {
            handle: "+15550101234",
            name: "Alex",
            mode: "reply",
            instructions: "Keep it brief",
          },
        ],
        updatedAt: "2026-10-01T00:00:00Z",
      },
    ],
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

let container: HTMLDivElement;
let root: Root;

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  webAgentMessagesController.reset();
  mocks.macs = [{ environmentId: macEnvId, label: "Studio Mac", primary: true }];
  mocks.environments = [
    { environmentId: macEnvId, connection: { phase: "connected" } },
    { environmentId: pcEnvId, connection: { phase: "connected" } },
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
  mocks.saveRemoteAgent.mockImplementation(async ({ input }) => ({
    _tag: "Success",
    value: makeOverview({
      agents: [],
      remoteAgents: [
        {
          environmentId: input.environmentId,
          environmentLabel: "Studio PC",
          vmAgentId: input.vmAgentId,
          name: "Nova",
          handle: "nova",
          enabled: input.enabled,
          online: true,
        },
      ],
    }),
  }));
  mocks.connectBridge.mockResolvedValue({
    _tag: "Success",
    value: makeOverview({ bridge: { connected: true, rules: "", updatedAt: null } }),
  });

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

describe("AgentMessagesToggle", () => {
  it("renders a native button switch with WCAG AA border, coarse-pointer sizing, reduced-motion guard, and toggles off while preserving contacts", async () => {
    act(() => root.render(<AgentMessagesToggle environmentId={macEnvId} agent={nova} />));
    await flushMicrotasks();

    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="agent-messages-toggle"]',
    );
    expect(toggle).not.toBeNull();
    expect(toggle?.tagName).toBe("BUTTON");
    expect(toggle?.getAttribute("role")).toBe("switch");
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    expect(toggle?.getAttribute("aria-label")).toBe("Messages for Nova");
    expect(toggle?.getAttribute("data-agent-messages")).toBe("on");
    expect(toggle?.className).toContain("pointer-coarse:min-h-8");
    expect(toggle?.className).toContain("motion-reduce:transition-none");
    expect(toggle?.className).toContain("max-md:border-emerald-700/80");

    const track = toggle?.querySelector('[data-slot="agent-messages-switch-track"]');
    const thumb = toggle?.querySelector('[data-slot="agent-messages-switch-thumb"]');
    expect(track?.className).toContain("motion-reduce:transition-none");
    expect(thumb?.className).toContain("motion-reduce:transition-none");

    await act(async () => {
      toggle!.click();
    });
    await flushMicrotasks();

    expect(mocks.saveLocalAgent).toHaveBeenCalledWith({
      environmentId: macEnvId,
      input: {
        vmAgentId: nova.vmAgentId,
        enabled: false,
        noteToSelf: true,
        contacts: [
          {
            handle: "+15550101234",
            name: "Alex",
            mode: "reply",
            instructions: "Keep it brief",
          },
        ],
      },
    });
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    expect(toggle?.getAttribute("data-agent-messages")).toBe("off");
  });

  it("connects the Mac bridge when turning an agent on while the bridge is paused", async () => {
    const pausedOff = makeOverview({
      bridge: { connected: false, rules: "", updatedAt: null },
      agents: [],
    });
    mocks.loadOverview.mockResolvedValue({ _tag: "Success", value: pausedOff });
    mocks.saveLocalAgent.mockResolvedValue({
      _tag: "Success",
      value: makeOverview({
        bridge: { connected: false, rules: "", updatedAt: null },
        agents: [
          {
            vmAgentId: nova.vmAgentId,
            enabled: true,
            noteToSelf: true,
            contacts: [],
            updatedAt: "2026-10-01T00:02:00Z",
          },
        ],
      }),
    });

    act(() => root.render(<AgentMessagesToggle environmentId={macEnvId} agent={nova} />));
    await flushMicrotasks();

    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="agent-messages-toggle"]',
    );
    expect(toggle?.getAttribute("aria-checked")).toBe("false");

    await act(async () => {
      toggle!.click();
    });
    await flushMicrotasks();

    expect(mocks.connectBridge).toHaveBeenCalledWith({
      environmentId: macEnvId,
      input: { connected: true },
    });
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
  });

  it("toggles remote non-Mac agents via the connected Mac bridge", async () => {
    mocks.loadOverview.mockResolvedValue({
      _tag: "Success",
      value: makeOverview({
        agents: [],
        remoteAgents: [
          {
            environmentId: pcEnvId,
            environmentLabel: "Studio PC",
            vmAgentId: nova.vmAgentId,
            name: "Nova",
            handle: "nova",
            enabled: true,
            online: true,
          },
        ],
      }),
    });

    act(() => root.render(<AgentMessagesToggle environmentId={pcEnvId} agent={nova} />));
    await flushMicrotasks();

    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="agent-messages-toggle"]',
    );
    expect(toggle?.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      toggle!.click();
    });
    await flushMicrotasks();

    expect(mocks.saveRemoteAgent).toHaveBeenCalledWith({
      environmentId: macEnvId,
      input: {
        environmentId: pcEnvId,
        vmAgentId: nova.vmAgentId,
        enabled: false,
      },
    });
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
  });

  it("says when a connected agent wasn't told, in a toast and in the switch's description", async () => {
    const remote = (enabled: boolean, textingNote?: "waiting" | "outdated") => ({
      _tag: "Success" as const,
      value: makeOverview({
        agents: [],
        remoteAgents: [
          {
            environmentId: pcEnvId,
            environmentLabel: "studio-pc.example.test",
            vmAgentId: nova.vmAgentId,
            name: "Nova",
            handle: "nova",
            enabled,
            online: true,
            ...(textingNote === undefined ? {} : { textingNote }),
          },
        ],
      }),
    });
    mocks.loadOverview.mockResolvedValue(remote(false));
    mocks.saveRemoteAgent
      .mockResolvedValueOnce(remote(true, "outdated"))
      .mockResolvedValueOnce(remote(false, "waiting"))
      .mockResolvedValueOnce(remote(true));

    act(() => root.render(<AgentMessagesToggle environmentId={pcEnvId} agent={nova} />));
    await flushMicrotasks();
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="agent-messages-toggle"]',
    )!;
    const click = async () => {
      await act(async () => toggle.click());
      await flushMicrotasks();
    };

    await click();
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(mocks.toastAdd).toHaveBeenLastCalledWith({
      type: "warning",
      title: "Texting is on, but Nova wasn't told",
      description: "Solla Code on its computer needs an update.",
    });
    expect(toggle.title).toBe(
      "Texting is on, but Nova wasn't told. Solla Code on its computer needs an update. Messages is on for Nova. Click to turn off.",
    );

    await click();
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(mocks.toastAdd).toHaveBeenLastCalledWith({
      type: "warning",
      title: "Texting is off, but Nova hasn't been told yet",
      description: "It will be told when its computer reconnects.",
    });

    // Told: nothing to say.
    await click();
    expect(mocks.toastAdd).toHaveBeenCalledTimes(2);
    expect(toggle.title).toBe("Messages is on for Nova. Click to turn off.");
  });

  it("renders nothing when no Mac Messages host is connected", async () => {
    mocks.macs = [];
    act(() => root.render(<AgentMessagesToggle environmentId={pcEnvId} agent={nova} />));
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="agent-messages-toggle"]')).toBeNull();
    expect(mocks.loadOverview).not.toHaveBeenCalled();
  });

  it("shows an error toast and keeps server state when saving fails", async () => {
    mocks.saveLocalAgent.mockResolvedValue({
      _tag: "Failure",
      cause: Cause.fail(new Error("Contact already belongs to another agent.")),
    });

    act(() => root.render(<AgentMessagesToggle environmentId={macEnvId} agent={nova} />));
    await flushMicrotasks();

    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="agent-messages-toggle"]',
    );
    await act(async () => {
      toggle!.click();
    });
    await flushMicrotasks();

    expect(mocks.toastAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        description: "Contact already belongs to another agent.",
      }),
    );
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
  });

  it("ignores stale focus-triggered messages.get responses after toggle() and isolates busy per agent", async () => {
    const initialOverview = makeOverview();
    const staleRefresh = deferred<{ _tag: "Success"; value: MessagesOverview }>();
    const pendingSave = deferred<{ _tag: "Success"; value: MessagesOverview }>();

    mocks.loadOverview
      .mockResolvedValueOnce({ _tag: "Success", value: initialOverview })
      .mockReturnValueOnce(staleRefresh.promise);
    mocks.saveLocalAgent.mockReturnValueOnce(pendingSave.promise);

    act(() => root.render(<AgentMessagesToggle environmentId={macEnvId} agent={nova} />));
    await flushMicrotasks();

    // Start a focus-triggered GET, then start Nova's toggle before that GET resolves.
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="agent-messages-toggle"]',
    )!;
    act(() => {
      toggle.click();
    });
    expect(toggle.disabled).toBe(true);

    // Switching to Vesper while Nova's save is in flight must NOT bleed busy onto Vesper.
    act(() => root.render(<AgentMessagesToggle environmentId={macEnvId} agent={vesper} />));
    const vesperToggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="agent-messages-toggle"]',
    )!;
    expect(vesperToggle.disabled).toBe(false);
    expect(vesperToggle.getAttribute("aria-busy")).toBeNull();

    // Switch back to Nova, resolve Nova's save (enabled: false), then resolve the stale GET (enabled: true).
    act(() => root.render(<AgentMessagesToggle environmentId={macEnvId} agent={nova} />));
    pendingSave.resolve({
      _tag: "Success",
      value: makeOverview({
        agents: [
          {
            ...initialOverview.agents[0]!,
            enabled: false,
          },
        ],
      }),
    });
    await flushMicrotasks();
    expect(
      container
        .querySelector('[data-testid="agent-messages-toggle"]')
        ?.getAttribute("aria-checked"),
    ).toBe("false");

    // Now the stale focus GET finishes with enabled: true — it must be discarded.
    staleRefresh.resolve({ _tag: "Success", value: initialOverview });
    await flushMicrotasks();
    expect(
      container
        .querySelector('[data-testid="agent-messages-toggle"]')
        ?.getAttribute("aria-checked"),
    ).toBe("false");
  });
});
