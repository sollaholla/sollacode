// @vitest-environment happy-dom

import { VmAgentId, type MessagesOverview } from "@t3tools/contracts";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ContactRow } from "./MessagesContactControls";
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("MessagesThreadPreview privacy redaction and unique keys", () => {
  it("redacts emails, IPv4, IPv6, and private hostnames across both activity metadata and preview text", () => {
    const overview = makeOverview([
      {
        id: "1",
        at: new Date().toISOString(),
        kind: "heard",
        vmAgentId: agentId,
        who: "alice@example.com in Family",
        preview: "Email me at work@example.com or studio-mac.ts.net",
      },
      {
        id: "2",
        at: new Date().toISOString(),
        kind: "sent",
        vmAgentId: agentId,
        who: "bob@example.com",
        preview: "Connected to 2001:db8::1 and mac-mini.local",
      },
      {
        id: "3",
        at: new Date().toISOString(),
        kind: "held",
        vmAgentId: agentId,
        who: "198.51.100.42",
        preview: "Burst held from 192.0.2.15",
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
      'button[aria-label^="Reveal "]',
    );
    expect(revealButtons.length).toBe(8);
    for (const button of revealButtons) {
      expect(button.className).not.toContain("max-md:min-h-11");
      expect(button.className).toContain("min-h-6");
    }

    const clone = container.cloneNode(true) as HTMLDivElement;
    for (const button of clone.querySelectorAll('button[aria-label^="Reveal "]')) {
      button.remove();
    }
    const unredactedText = clone.textContent ?? "";
    for (const secret of [
      "alice@example.com",
      "work@example.com",
      "studio-mac.ts.net",
      "bob@example.com",
      "2001:db8::1",
      "2001:db8",
      "mac-mini.local",
      "198.51.100.42",
      "192.0.2.15",
    ]) {
      expect(unredactedText).not.toContain(secret);
    }
    expect(unredactedText).toContain("in Family to Nova");

    // Plain-text inline redaction used by Select items keeps non-sensitive words intact.
    expect(redactSensitiveTextInline("Studio Mac")).toBe("Studio Mac");
    expect(redactSensitiveTextInline("me@studio-mac.ts.net")).not.toContain("me@studio-mac.ts.net");
    expect(redactSensitiveTextInline("mac-mini.local")).not.toContain("mac-mini.local");
  });

  it("renders simultaneous identical attachment entries without duplicate React key warnings", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const sameMs = "2026-10-01T12:00:00.000Z";
    const overview = makeOverview([
      {
        at: sameMs,
        kind: "heard",
        vmAgentId: agentId,
        who: "Alex",
        preview: "(attachment)",
      },
      {
        at: sameMs,
        kind: "heard",
        vmAgentId: agentId,
        who: "Alex",
        preview: "(attachment)",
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

    const duplicateKeyWarnings = errorSpy.mock.calls.filter((args) =>
      String(args[0] ?? "").includes("same key"),
    );
    expect(duplicateKeyWarnings).toHaveLength(0);
    expect(container.querySelectorAll("li")).toHaveLength(2);
  });

  it("supports roving tabIndex, SC 2.5.8 sizing, light contrast, and instruction redaction in ContactRow", () => {
    const onMode = vi.fn();
    const renderRow = (mode: "reply" | "listen") =>
      act(() =>
        root.render(
          <ul>
            <ContactRow
              contact={{
                handle: "+15550101234",
                name: "Alex",
                mode,
                allowGroupChats: true,
                instructions: "CC alex@example.com or 2001:db8::1 for receipts",
              }}
              onMode={onMode}
              onEdit={() => undefined}
              onRemove={() => undefined}
            />
          </ul>,
        ),
      );

    renderRow("reply");
    expect(container.textContent).not.toContain("alex@example.com");
    expect(container.textContent).not.toContain("2001:db8");
    const groupsBadge = Array.from(container.querySelectorAll("span")).find(
      (node) => node.textContent?.trim() === "Groups",
    );
    expect(groupsBadge?.className).toContain("text-amber-800");

    const radios = container.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    expect(radios).toHaveLength(2);
    expect(radios[0]?.className).toContain("min-h-6");
    expect(radios[0]?.tabIndex).toBe(0);
    expect(radios[1]?.tabIndex).toBe(-1);

    radios[0]?.focus();
    act(() => {
      radios[0]?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(onMode).toHaveBeenLastCalledWith("listen");
    expect(document.activeElement).toBe(radios[1]);

    renderRow("listen");
    expect(radios[0]?.tabIndex).toBe(-1);
    expect(radios[1]?.tabIndex).toBe(0);

    act(() => {
      radios[1]?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(onMode).toHaveBeenLastCalledWith("reply");
    expect(document.activeElement).toBe(radios[0]);
  });
});
