import {
  executeAgentMessagesToggle,
  resolveAgentMessagesToggleState,
} from "@t3tools/client-runtime/state/agent-messages";
import { EnvironmentId, VmAgentId, type MessagesOverview } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { mobileAgentMessagesController, resolveMobileMessagesMacIds } from "./mobileAgentMessages";

const macPrimary = EnvironmentId.make("mac-primary");
const macSecondary = EnvironmentId.make("mac-secondary");
const pcEnvId = EnvironmentId.make("pc-1");
const agentA = VmAgentId.make("agent-a");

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
        vmAgentId: agentA,
        enabled: true,
        noteToSelf: true,
        contacts: [],
        updatedAt: "2026-10-01T00:00:00Z",
      },
    ],
    ...overrides,
  };
}

describe("mobileAgentMessages", () => {
  beforeEach(() => {
    mobileAgentMessagesController.reset();
  });

  it("sorts connected Mac environments and retains committed overview across screen revisits", async () => {
    const overview = makeOverview();
    await mobileAgentMessagesController.refreshMac(macPrimary, async () => overview);

    const macIds = resolveMobileMessagesMacIds([
      {
        environmentId: macPrimary,
        sharedThrough: null,
        connection: { phase: "connected" },
        serverConfig: { environment: { platform: { os: "darwin" } } },
      },
      {
        environmentId: pcEnvId,
        sharedThrough: null,
        connection: { phase: "connected" },
        serverConfig: { environment: { platform: { os: "win32" } } },
      },
      {
        environmentId: macSecondary,
        sharedThrough: "Studio Mac",
        connection: { phase: "connected" },
        serverConfig: { environment: { platform: { os: "darwin" } } },
      },
    ]);
    expect(macIds).toEqual([macPrimary, macSecondary]);

    const state = resolveAgentMessagesToggleState({
      agentEnvironmentId: macPrimary,
      vmAgentId: agentA,
      macEnvironmentIds: macIds,
      overviewByMac: mobileAgentMessagesController.getSnapshot(),
    });
    expect(state).toMatchObject({
      kind: "local",
      macEnvironmentId: macPrimary,
      enabled: true,
    });
  });

  it("toggles remote agents on a connected Mac and forces reload on save failure", async () => {
    const initial = makeOverview({
      agents: [],
      remoteAgents: [
        {
          environmentId: pcEnvId,
          environmentLabel: "Studio PC",
          vmAgentId: agentA,
          name: "Nova",
          handle: "nova",
          enabled: true,
          online: true,
        },
      ],
    });
    mobileAgentMessagesController.commitOverview(macPrimary, initial);

    const state = resolveAgentMessagesToggleState({
      agentEnvironmentId: pcEnvId,
      vmAgentId: agentA,
      macEnvironmentIds: [macPrimary],
      overviewByMac: mobileAgentMessagesController.getSnapshot(),
    })!;

    const loadOverview = vi.fn().mockResolvedValue(initial);
    const failed = await executeAgentMessagesToggle({
      agentEnvironmentId: pcEnvId,
      vmAgentId: agentA,
      state,
      nextEnabled: false,
      controller: mobileAgentMessagesController,
      saveLocal: vi.fn(),
      saveRemote: vi.fn().mockResolvedValue({ ok: false as const, errorMessage: "Bridge offline" }),
      connectBridge: vi.fn(),
      loadOverview,
    });

    expect(failed).toEqual({
      outcome: "save-failed",
      nextEnabled: false,
      message: "Bridge offline",
    });
    expect(loadOverview).toHaveBeenCalledWith(macPrimary);
  });
});
