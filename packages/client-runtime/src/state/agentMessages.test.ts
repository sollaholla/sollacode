import {
  EnvironmentId,
  VmAgentId,
  type MessagesOverview,
  type MessagesRemoteAgent,
  type VmAgentMessagesSettings,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  buildLocalAgentMessagesSetInput,
  buildRemoteAgentMessagesSetInput,
  createAgentMessagesController,
  describeAgentMessagesToggle,
  describeTextingNote,
  executeAgentMessagesToggle,
  resolveAgentMessagesToggleState,
  sortMessagesMacEnvironmentIds,
} from "./agentMessages.ts";

const macEnvId = EnvironmentId.make("mac-1");
const macEnvId2 = EnvironmentId.make("mac-2");
const pcEnvId = EnvironmentId.make("pc-1");
const agentA = VmAgentId.make("agent-a");
const agentB = VmAgentId.make("agent-b");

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
    agents: [],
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

describe("agentMessages state helpers", () => {
  it("sorts connected Mac hosts with the primary Mac first", () => {
    expect(
      sortMessagesMacEnvironmentIds([
        { environmentId: pcEnvId, isMac: false, connected: true, primary: false },
        { environmentId: macEnvId2, isMac: true, connected: true, primary: false },
        {
          environmentId: EnvironmentId.make("mac-offline"),
          isMac: true,
          connected: false,
          primary: true,
        },
        { environmentId: macEnvId, isMac: true, connected: true, primary: true },
      ]),
    ).toEqual([macEnvId, macEnvId2]);
  });

  it("resolves a Mac-local agent whether currently enabled, disabled, or unconfigured", () => {
    const configured: VmAgentMessagesSettings = {
      vmAgentId: agentA,
      enabled: true,
      noteToSelf: true,
      contacts: [
        {
          handle: "+15550101234",
          name: "Alex",
          mode: "reply",
          instructions: null,
        },
      ],
      updatedAt: "2026-10-01T00:00:00Z",
    };
    const overview = makeOverview({ agents: [configured] });

    const enabledState = resolveAgentMessagesToggleState({
      agentEnvironmentId: macEnvId,
      vmAgentId: agentA,
      macEnvironmentIds: [macEnvId],
      overviewByMac: { [macEnvId]: overview },
    });
    expect(enabledState).toMatchObject({
      kind: "local",
      macEnvironmentId: macEnvId,
      enabled: true,
      bridgeConnected: true,
      canToggle: true,
    });

    const unconfiguredState = resolveAgentMessagesToggleState({
      agentEnvironmentId: macEnvId,
      vmAgentId: agentB,
      macEnvironmentIds: [macEnvId],
      overviewByMac: { [macEnvId]: overview },
    });
    expect(unconfiguredState).toMatchObject({
      kind: "local",
      macEnvironmentId: macEnvId,
      enabled: false,
      settings: null,
    });
  });

  it("returns null when the Mac host reports Messages unsupported or has not loaded yet", () => {
    expect(
      resolveAgentMessagesToggleState({
        agentEnvironmentId: macEnvId,
        vmAgentId: agentA,
        macEnvironmentIds: [macEnvId],
        overviewByMac: {},
      }),
    ).toBeNull();

    expect(
      resolveAgentMessagesToggleState({
        agentEnvironmentId: macEnvId,
        vmAgentId: agentA,
        macEnvironmentIds: [macEnvId],
        overviewByMac: {
          [macEnvId]: makeOverview({
            host: {
              supported: false,
              read: "unknown",
              send: "unknown",
              detail: null,
              listening: false,
            },
          }),
        },
      }),
    ).toBeNull();
  });

  it("resolves remote non-Mac agents and prefers a Mac where the remote agent is enabled", () => {
    const primaryMacOverview = makeOverview({
      remoteAgents: [
        {
          environmentId: pcEnvId,
          environmentLabel: "Studio PC",
          vmAgentId: agentA,
          name: "Nova",
          handle: "nova",
          enabled: false,
          online: false,
        },
        {
          environmentId: pcEnvId,
          environmentLabel: "Studio PC",
          vmAgentId: agentB,
          name: "Vesper",
          handle: "vesper",
          enabled: false,
          online: true,
        },
      ],
    });
    const secondaryMacOverview = makeOverview({
      remoteAgents: [
        {
          environmentId: pcEnvId,
          environmentLabel: "Studio PC",
          vmAgentId: agentB,
          name: "Vesper",
          handle: "vesper",
          enabled: true,
          online: false,
        },
      ],
    });

    // Offline and disabled cannot be turned on until online.
    expect(
      resolveAgentMessagesToggleState({
        agentEnvironmentId: pcEnvId,
        vmAgentId: agentA,
        macEnvironmentIds: [macEnvId, macEnvId2],
        overviewByMac: { [macEnvId]: primaryMacOverview, [macEnvId2]: secondaryMacOverview },
      }),
    ).toMatchObject({
      kind: "remote",
      macEnvironmentId: macEnvId,
      enabled: false,
      canToggle: false,
    });

    // Across multiple Macs, the Mac with the remote agent enabled wins even if secondary.
    expect(
      resolveAgentMessagesToggleState({
        agentEnvironmentId: pcEnvId,
        vmAgentId: agentB,
        macEnvironmentIds: [macEnvId, macEnvId2],
        overviewByMac: { [macEnvId]: primaryMacOverview, [macEnvId2]: secondaryMacOverview },
      }),
    ).toMatchObject({
      kind: "remote",
      macEnvironmentId: macEnvId2,
      enabled: true,
      canToggle: true,
    });
  });

  it("enforces single-owner noteToSelf on re-enable and auto-claims noteToSelf when unreachable", () => {
    const disabledPreviousOwner: VmAgentMessagesSettings = {
      vmAgentId: agentA,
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
      updatedAt: "2026-10-01T00:00:00Z",
    };
    const activeNewOwner: VmAgentMessagesSettings = {
      vmAgentId: agentB,
      enabled: true,
      noteToSelf: true,
      contacts: [],
      updatedAt: "2026-10-01T00:01:00Z",
    };

    // Re-enabling Agent A after Agent B claimed noteToSelf must NOT create a dual owner.
    expect(
      buildLocalAgentMessagesSetInput({
        vmAgentId: agentA,
        nextEnabled: true,
        settings: disabledPreviousOwner,
        overview: makeOverview({ agents: [disabledPreviousOwner, activeNewOwner] }),
      }),
    ).toEqual({
      vmAgentId: agentA,
      enabled: true,
      noteToSelf: false,
      contacts: disabledPreviousOwner.contacts,
    });

    // Re-enabling Agent A when nobody else holds noteToSelf restores its noteToSelf: true.
    expect(
      buildLocalAgentMessagesSetInput({
        vmAgentId: agentA,
        nextEnabled: true,
        settings: disabledPreviousOwner,
        overview: makeOverview({
          agents: [disabledPreviousOwner, { ...activeNewOwner, enabled: false }],
        }),
      }),
    ).toEqual({
      vmAgentId: agentA,
      enabled: true,
      noteToSelf: true,
      contacts: disabledPreviousOwner.contacts,
    });

    // Re-enabling a disabled agent with noteToSelf: false and no contacts claims noteToSelf
    // when no other agent holds it so the enabled agent is not silently unreachable.
    const disabledWithoutContacts: VmAgentMessagesSettings = {
      vmAgentId: agentA,
      enabled: false,
      noteToSelf: false,
      contacts: [],
      updatedAt: "2026-10-01T00:00:00Z",
    };
    expect(
      buildLocalAgentMessagesSetInput({
        vmAgentId: agentA,
        nextEnabled: true,
        settings: disabledWithoutContacts,
        overview: makeOverview({ agents: [disabledWithoutContacts] }),
      }),
    ).toEqual({
      vmAgentId: agentA,
      enabled: true,
      noteToSelf: true,
      contacts: [],
    });

    // Disabling keeps saved noteToSelf and contacts intact.
    expect(
      buildLocalAgentMessagesSetInput({
        vmAgentId: agentA,
        nextEnabled: false,
        settings: { ...disabledPreviousOwner, enabled: true },
        overview: makeOverview({ agents: [{ ...disabledPreviousOwner, enabled: true }] }),
      }),
    ).toEqual({
      vmAgentId: agentA,
      enabled: false,
      noteToSelf: true,
      contacts: disabledPreviousOwner.contacts,
    });

    expect(
      buildRemoteAgentMessagesSetInput({
        agentEnvironmentId: pcEnvId,
        vmAgentId: agentB,
        nextEnabled: false,
      }),
    ).toEqual({
      environmentId: pcEnvId,
      vmAgentId: agentB,
      enabled: false,
    });
  });

  it("drops stale in-flight refreshMac results after a mutation and bypasses stale promises when forced", async () => {
    const controller = createAgentMessagesController();
    const initial = makeOverview({
      agents: [
        { vmAgentId: agentA, enabled: true, noteToSelf: true, contacts: [], updatedAt: null },
      ],
    });
    const toggledOff = makeOverview({
      agents: [
        { vmAgentId: agentA, enabled: false, noteToSelf: true, contacts: [], updatedAt: null },
      ],
    });
    const freshAfterError = makeOverview({
      agents: [
        { vmAgentId: agentA, enabled: true, noteToSelf: false, contacts: [], updatedAt: null },
      ],
    });

    const staleGet = deferred<MessagesOverview | null>();
    const stalePromise = controller.refreshMac(macEnvId, () => staleGet.promise);

    // Commit a newer mutation while the initial GET is still in flight.
    controller.commitOverview(macEnvId, toggledOff);
    expect(controller.getSnapshot()[macEnvId]).toBe(toggledOff);

    // The older GET resolves later and must NOT overwrite `toggledOff`.
    staleGet.resolve(initial);
    await stalePromise;
    expect(controller.getSnapshot()[macEnvId]).toBe(toggledOff);

    // Resetting while a revision-0 GET is in flight must prevent that GET from resurrecting stale data.
    controller.reset();
    const preResetGet = deferred<MessagesOverview | null>();
    const preResetPromise = controller.refreshMac(macEnvId, () => preResetGet.promise);
    controller.reset();
    preResetGet.resolve(initial);
    await preResetPromise;
    expect(controller.getSnapshot()[macEnvId]).toBeUndefined();

    // Forced refresh starts a new load even when an earlier GET is still pending.
    const slowGet = deferred<MessagesOverview | null>();
    const fastForcedGet = deferred<MessagesOverview | null>();
    const p1 = controller.refreshMac(macEnvId, () => slowGet.promise);
    const p2 = controller.refreshMac(macEnvId, () => fastForcedGet.promise, { force: true });
    expect(p2).not.toBe(p1);
    fastForcedGet.resolve(freshAfterError);
    await p2;
    slowGet.resolve(initial);
    await p1;
    expect(controller.getSnapshot()[macEnvId]).toBe(freshAfterError);
  });

  it("executes toggle mutations, auto-connects paused bridges, and forces refresh on failure", async () => {
    const controller = createAgentMessagesController();
    const pausedOverview = makeOverview({
      bridge: { connected: false, rules: "", updatedAt: null },
      agents: [],
    });
    const savedOverview = makeOverview({
      bridge: { connected: false, rules: "", updatedAt: null },
      agents: [
        { vmAgentId: agentA, enabled: true, noteToSelf: true, contacts: [], updatedAt: null },
      ],
    });
    const connectedOverview = makeOverview({
      bridge: { connected: true, rules: "", updatedAt: null },
      agents: savedOverview.agents,
    });
    controller.commitOverview(macEnvId, pausedOverview);

    const state = resolveAgentMessagesToggleState({
      agentEnvironmentId: macEnvId,
      vmAgentId: agentA,
      macEnvironmentIds: [macEnvId],
      overviewByMac: controller.getSnapshot(),
    })!;

    const loadOverview = vi.fn().mockResolvedValue(pausedOverview);
    const connectBridge = vi
      .fn()
      .mockResolvedValue({ ok: true as const, overview: connectedOverview });
    const outcome = await executeAgentMessagesToggle({
      agentEnvironmentId: macEnvId,
      vmAgentId: agentA,
      state,
      controller,
      saveLocal: vi.fn().mockResolvedValue({ ok: true as const, overview: savedOverview }),
      saveRemote: vi.fn(),
      connectBridge,
      loadOverview,
    });

    expect(outcome).toEqual({ outcome: "saved" });
    expect(connectBridge).toHaveBeenCalledWith(macEnvId);
    expect(controller.getSnapshot()[macEnvId]).toBe(connectedOverview);

    // Failure triggers forced reload and returns save-failed.
    const failedOutcome = await executeAgentMessagesToggle({
      agentEnvironmentId: macEnvId,
      vmAgentId: agentA,
      state: resolveAgentMessagesToggleState({
        agentEnvironmentId: macEnvId,
        vmAgentId: agentA,
        macEnvironmentIds: [macEnvId],
        overviewByMac: controller.getSnapshot(),
      })!,
      controller,
      saveLocal: vi.fn().mockResolvedValue({ ok: false as const, errorMessage: "Denied" }),
      saveRemote: vi.fn(),
      connectBridge,
      loadOverview,
    });
    expect(failedOutcome).toEqual({
      outcome: "save-failed",
      nextEnabled: false,
      message: "Denied",
    });
    expect(loadOverview).toHaveBeenCalledWith(macEnvId);

    // Resetting while a toggle mutation is in flight must discard the stale commit and report "stale".
    const pendingToggle = deferred<{ ok: true; overview: MessagesOverview }>();
    const activeState = resolveAgentMessagesToggleState({
      agentEnvironmentId: macEnvId,
      vmAgentId: agentA,
      macEnvironmentIds: [macEnvId],
      overviewByMac: controller.getSnapshot(),
    })!;
    const togglePromise = executeAgentMessagesToggle({
      agentEnvironmentId: macEnvId,
      vmAgentId: agentA,
      state: activeState,
      controller,
      saveLocal: () => pendingToggle.promise,
      saveRemote: vi.fn(),
      connectBridge,
      loadOverview,
    });
    controller.reset();
    pendingToggle.resolve({ ok: true, overview: connectedOverview });
    await expect(togglePromise).resolves.toEqual({ outcome: "stale" });
    expect(controller.getSnapshot()[macEnvId]).toBeUndefined();

    // Resetting while a save failure or bridge-connect failure is in flight returns "stale"
    // without surfacing stale error banners or re-triggering loadOverview.
    controller.commitOverview(macEnvId, pausedOverview);
    const pausedState = resolveAgentMessagesToggleState({
      agentEnvironmentId: macEnvId,
      vmAgentId: agentA,
      macEnvironmentIds: [macEnvId],
      overviewByMac: controller.getSnapshot(),
    })!;
    const loadAfterReset = vi.fn().mockResolvedValue(pausedOverview);
    const pendingSaveFailure = deferred<{ ok: false; errorMessage: string }>();
    const saveFailurePromise = executeAgentMessagesToggle({
      agentEnvironmentId: macEnvId,
      vmAgentId: agentA,
      state: pausedState,
      controller,
      saveLocal: () => pendingSaveFailure.promise,
      saveRemote: vi.fn(),
      connectBridge,
      loadOverview: loadAfterReset,
    });
    controller.reset();
    pendingSaveFailure.resolve({ ok: false, errorMessage: "Stale save failure" });
    await expect(saveFailurePromise).resolves.toEqual({ outcome: "stale" });
    expect(loadAfterReset).not.toHaveBeenCalled();

    controller.commitOverview(macEnvId, pausedOverview);
    const pausedStateForConnect = resolveAgentMessagesToggleState({
      agentEnvironmentId: macEnvId,
      vmAgentId: agentA,
      macEnvironmentIds: [macEnvId],
      overviewByMac: controller.getSnapshot(),
    })!;
    const pendingConnectFailure = deferred<{ ok: false; errorMessage: string }>();
    const connectFailurePromise = executeAgentMessagesToggle({
      agentEnvironmentId: macEnvId,
      vmAgentId: agentA,
      state: pausedStateForConnect,
      controller,
      saveLocal: vi.fn().mockResolvedValue({ ok: true as const, overview: savedOverview }),
      saveRemote: vi.fn(),
      connectBridge: () => pendingConnectFailure.promise,
      loadOverview: loadAfterReset,
    });
    await Promise.resolve();
    controller.reset();
    pendingConnectFailure.resolve({ ok: false, errorMessage: "Stale connect failure" });
    await expect(connectFailurePromise).resolves.toEqual({ outcome: "stale" });
    expect(controller.getSnapshot()[macEnvId]).toBeUndefined();
  });

  const connectedNova: MessagesRemoteAgent = {
    environmentId: pcEnvId,
    environmentLabel: "studio-pc.example.test",
    vmAgentId: agentA,
    name: "Nova",
    handle: "nova",
    enabled: false,
    online: false,
  };

  it("says in plain words when a connected agent wasn't told, without naming its computer", () => {
    const read = (agent: Partial<MessagesRemoteAgent>) => {
      const note = describeTextingNote({ ...connectedNova, ...agent });
      return note === null ? null : `${note.title}. ${note.detail}`;
    };
    expect(read({})).toBeNull();
    expect(read({ enabled: true, textingNote: "outdated" })).toBe(
      "Texting is on, but Nova wasn't told. Solla Code on its computer needs an update.",
    );
    expect(read({ textingNote: "outdated" })).toBe(
      "Texting is off, but Nova wasn't told. Solla Code on its computer needs an update.",
    );
    expect(read({ textingNote: "waiting" })).toBe(
      "Texting is off, but Nova hasn't been told yet. It will be told when its computer reconnects.",
    );
    expect(read({ enabled: true, textingNote: "waiting" })).toBe(
      "Texting is on, but Nova hasn't been told yet. It will be told when its computer reconnects.",
    );
  });

  it("lets an unreachable agent's missed turn-off be taken back, on the Mac that has it", () => {
    const resolve = (textingNote?: MessagesRemoteAgent["textingNote"]) =>
      resolveAgentMessagesToggleState({
        agentEnvironmentId: pcEnvId,
        vmAgentId: agentA,
        macEnvironmentIds: [macEnvId, macEnvId2],
        overviewByMac: {
          [macEnvId]: makeOverview({ remoteAgents: [connectedNova] }),
          [macEnvId2]: makeOverview({
            remoteAgents: [
              { ...connectedNova, ...(textingNote === undefined ? {} : { textingNote }) },
            ],
          }),
        },
      });
    expect(resolve()).toMatchObject({ macEnvironmentId: macEnvId, canToggle: false });
    expect(resolve("waiting")).toMatchObject({ macEnvironmentId: macEnvId2, canToggle: true });
    // Its computer answered, so turning texting on needs it back.
    expect(resolve("outdated")).toMatchObject({ macEnvironmentId: macEnvId2, canToggle: false });
  });

  it("returns what a connected agent wasn't told with a saved toggle", async () => {
    const toggle = async (after: Partial<MessagesRemoteAgent>, bridgeConnected = true) => {
      const controller = createAgentMessagesController();
      const before = makeOverview({ remoteAgents: [{ ...connectedNova, online: true }] });
      const saved = makeOverview({
        bridge: { connected: bridgeConnected, rules: "", updatedAt: null },
        remoteAgents: [{ ...connectedNova, online: true, enabled: true, ...after }],
      });
      return executeAgentMessagesToggle({
        agentEnvironmentId: pcEnvId,
        vmAgentId: agentA,
        state: resolveAgentMessagesToggleState({
          agentEnvironmentId: pcEnvId,
          vmAgentId: agentA,
          macEnvironmentIds: [macEnvId],
          overviewByMac: { [macEnvId]: before },
        })!,
        controller,
        saveLocal: vi.fn(),
        saveRemote: vi.fn().mockResolvedValue({ ok: true as const, overview: saved }),
        // Told by the time the Mac's Messages connected.
        connectBridge: vi.fn().mockResolvedValue({
          ok: true as const,
          overview: makeOverview({
            remoteAgents: [{ ...connectedNova, online: true, enabled: true }],
          }),
        }),
        loadOverview: vi.fn(),
      });
    };
    expect(await toggle({})).toEqual({ outcome: "saved" });
    expect(await toggle({ textingNote: "outdated" })).toEqual({
      outcome: "saved",
      note: {
        title: "Texting is on, but Nova wasn't told",
        detail: "Solla Code on its computer needs an update.",
      },
    });
    expect(await toggle({ textingNote: "outdated" }, false)).toEqual({ outcome: "saved" });
  });

  it("describes active, paused, off, and offline toggle states clearly", () => {
    expect(
      describeAgentMessagesToggle({
        agentName: "Nova",
        enabled: true,
        bridgeConnected: true,
        canToggle: true,
      }),
    ).toEqual({
      ariaLabel: "Messages for Nova",
      title: "Messages is on for Nova. Click to turn off.",
      statusText: "Hears texts as they arrive",
    });

    expect(
      describeAgentMessagesToggle({
        agentName: "Nova",
        enabled: true,
        bridgeConnected: false,
        canToggle: true,
      }).title,
    ).toContain("paused on Mac");

    expect(
      describeAgentMessagesToggle({
        agentName: "Nova",
        enabled: false,
        bridgeConnected: true,
        canToggle: false,
      }).title,
    ).toContain("offline");
  });
});
