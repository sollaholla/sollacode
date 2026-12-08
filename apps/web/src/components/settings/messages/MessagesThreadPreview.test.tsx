// @vitest-environment happy-dom

import { VmAgentId, type MessagesOverview } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ThreadPreview } from "./MessagesThreadPreview";

const agentId = VmAgentId.make("agent-1");

function makeOverview(activity: NonNullable<MessagesOverview["activity"]>): MessagesOverview {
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
    activity,
  };
}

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

describe("MessagesThreadPreview privacy redaction", () => {
  it("redacts raw email and IP contact addresses in activity metadata instead of rendering plain text", () => {
    const overview = makeOverview([
      {
        at: new Date().toISOString(),
        kind: "heard",
        vmAgentId: agentId,
        who: "alice@example.com in Family",
        preview: "Dinner at 7?",
      },
      {
        at: new Date().toISOString(),
        kind: "sent",
        vmAgentId: agentId,
        who: "bob@example.com",
        preview: "On my way",
      },
      {
        at: new Date().toISOString(),
        kind: "held",
        vmAgentId: agentId,
        who: "198.51.100.42",
        preview: "Burst held",
      },
    ]);

    act(() =>
      root.render(
        <ThreadPreview
          overview={overview}
          agentName={() => "Nova"}
          connecting={false}
          ready
          onConnect={() => undefined}
        />,
      ),
    );

    const revealButtons = container.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="Reveal contact address"]',
    );
    expect(revealButtons.length).toBe(3);

    // Each sensitive value must be inside a blurred reveal button, never leaked as plain text outside it.
    const clone = container.cloneNode(true) as HTMLDivElement;
    for (const button of clone.querySelectorAll('button[aria-label="Reveal contact address"]')) {
      button.remove();
    }
    const unredactedText = clone.textContent ?? "";
    expect(unredactedText).not.toContain("alice@example.com");
    expect(unredactedText).not.toContain("bob@example.com");
    expect(unredactedText).not.toContain("198.51.100.42");
    expect(unredactedText).toContain("in Family to Nova");
  });
});
