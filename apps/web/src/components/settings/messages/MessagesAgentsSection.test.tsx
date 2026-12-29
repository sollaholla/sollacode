// @vitest-environment happy-dom

import { EnvironmentId, VmAgentId, type MessagesRemoteAgent } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../../state/agentMessagesStore", () => ({ webAgentMessagesController: {} }));
vi.mock("../../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../../state/vmAgents", () => ({ vmAgentEnvironment: {} }));

import { ConnectedAgentsSection } from "./MessagesAgentsSection";

const nova: MessagesRemoteAgent = {
  environmentId: EnvironmentId.make("pc-1"),
  environmentLabel: "studio-pc.example.test",
  vmAgentId: VmAgentId.make("agent-1"),
  name: "Nova",
  handle: "nova",
  enabled: false,
  online: false,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("ConnectedAgentsSection", () => {
  const onChange = vi.fn(async () => {});
  const render = (agent: Partial<MessagesRemoteAgent>) => {
    act(() =>
      root.render(
        <ConnectedAgentsSection
          agents={[{ ...nova, ...agent }]}
          commands={{ environmentId: EnvironmentId.make("mac-1"), setOverview: vi.fn() }}
          onChange={onChange}
        />,
      ),
    );
    return {
      note: container.querySelector('[role="status"]')?.textContent ?? null,
      toggle: container.querySelector<HTMLElement>('[role="switch"]')!,
    };
  };

  it("shows under the agent that it wasn't told, without naming its computer", () => {
    expect(render({ online: true, enabled: true }).note).toBeNull();
    expect(render({ online: true, enabled: true, textingNote: "outdated" }).note).toBe(
      "Texting is on, but Nova wasn't told. Solla Code on its computer needs an update.",
    );
    const { note } = render({ textingNote: "waiting" });
    expect(note).toBe(
      "Texting is off, but Nova hasn't been told yet. It will be told when its computer reconnects.",
    );
    expect(note).not.toContain("studio-pc");
  });

  it("lets a turn-off its computer missed be taken back while that computer is away", async () => {
    expect(render({}).toggle.getAttribute("aria-disabled")).toBe("true");
    const { toggle } = render({ textingNote: "waiting" });
    expect(toggle.getAttribute("aria-disabled")).not.toBe("true");
    await act(async () => toggle.click());
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Nova" }),
      true,
      undefined,
    );
  });
});
