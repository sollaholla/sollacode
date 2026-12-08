import {
  EnvironmentId,
  VmAgentId,
  type MessagesOverview,
  type VmAgentMessagesSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildLocalAgentMessagesSetInput,
  buildRemoteAgentMessagesSetInput,
  describeAgentMessagesToggle,
  resolveAgentMessagesToggleState,
} from "./agentMessages.ts";

const macEnvId = EnvironmentId.make("mac-1");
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

describe("agentMessages state helpers", () => {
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

  it("resolves remote non-Mac agents bridged through a connected Mac", () => {
    const overview = makeOverview({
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
        macEnvironmentIds: [macEnvId],
        overviewByMac: { [macEnvId]: overview },
      }),
    ).toMatchObject({
      kind: "remote",
      macEnvironmentId: macEnvId,
      enabled: false,
      canToggle: false,
    });

    // Offline but enabled can still be turned off.
    expect(
      resolveAgentMessagesToggleState({
        agentEnvironmentId: pcEnvId,
        vmAgentId: agentB,
        macEnvironmentIds: [macEnvId],
        overviewByMac: { [macEnvId]: overview },
      }),
    ).toMatchObject({
      kind: "remote",
      macEnvironmentId: macEnvId,
      enabled: true,
      canToggle: true,
    });
  });

  it("preserves contacts and noteToSelf when toggling a local agent off and back on", () => {
    const existing: VmAgentMessagesSettings = {
      vmAgentId: agentA,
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
    };
    const overview = makeOverview({ agents: [existing] });

    const disablePayload = buildLocalAgentMessagesSetInput({
      vmAgentId: agentA,
      nextEnabled: false,
      settings: existing,
      overview,
    });
    expect(disablePayload).toEqual({
      vmAgentId: agentA,
      enabled: false,
      noteToSelf: true,
      contacts: existing.contacts,
    });

    // Enabling a brand-new second agent does not steal noteToSelf when agentA holds it.
    const secondPayload = buildLocalAgentMessagesSetInput({
      vmAgentId: agentB,
      nextEnabled: true,
      settings: null,
      overview,
    });
    expect(secondPayload).toEqual({
      vmAgentId: agentB,
      enabled: true,
      noteToSelf: false,
      contacts: [],
    });

    // Enabling a first agent claims noteToSelf automatically.
    const firstPayload = buildLocalAgentMessagesSetInput({
      vmAgentId: agentB,
      nextEnabled: true,
      settings: null,
      overview: makeOverview({ agents: [] }),
    });
    expect(firstPayload).toEqual({
      vmAgentId: agentB,
      enabled: true,
      noteToSelf: true,
      contacts: [],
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
