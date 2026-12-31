// @vitest-environment happy-dom
import { EventId, type OrchestrationThreadActivity, TurnId } from "@t3tools/contracts";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { useProviderUsageLedgerStore } from "../providerUsageLedgerStore";
import { useProviderUsageLedgerRecorder } from "./useProviderUsageLedgerRecorder";

const setItem = vi.hoisted(() => {
  const write = vi.fn(() => {
    throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
  });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: write });
  return write;
});

function Chat({ activities }: { activities: OrchestrationThreadActivity[] }) {
  useProviderUsageLedgerRecorder("codex", activities);
  const [draft, setDraft] = useState("");
  return (
    <section>
      <p>Conversation</p>
      <textarea
        aria-label="Message"
        value={draft}
        onInput={(event) => setDraft(event.currentTarget.value)}
      />
    </section>
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps the conversation and editable composer mounted when the usage write hits quota", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date"] });
  const container = document.createElement("div");
  const root = createRoot(container);
  const first: OrchestrationThreadActivity = {
    id: EventId.make("usage"),
    turnId: TurnId.make("first"),
    tone: "info",
    kind: "context-window.updated",
    summary: "Usage",
    createdAt: "2026-09-01T12:00:00.000Z",
    payload: { lastInputTokens: 10 },
  };
  const second = { ...first, id: EventId.make("update"), turnId: TurnId.make("second") };
  try {
    await act(() => root.render(<Chat activities={[first]} />));
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(container.querySelector("textarea")).not.toBeNull();

    await act(() => root.render(null));
    vi.setSystemTime(Date.now() + 30_000);
    await act(() => root.render(<Chat activities={[first]} />));
    expect(setItem).toHaveBeenCalledTimes(2);
    const composer = container.querySelector("textarea")!;
    const type = async (value: string) => {
      await act(() => {
        composer.value = value;
        composer.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    await type("Still typing");
    vi.setSystemTime(Date.now() + 30_000);
    await act(() => root.render(<Chat activities={[first, second]} />));
    expect(setItem).toHaveBeenCalledTimes(4);
    expect(Object.keys(useProviderUsageLedgerStore.getState().ledger.turns)).toHaveLength(2);
    expect(container.querySelector("p")?.textContent).toBe("Conversation");
    expect(container.querySelector("textarea")).toBe(composer);
    expect(composer.value).toBe("Still typing");
    await type("Still typing after the update");
    expect(composer.value).toBe("Still typing after the update");
  } finally {
    await act(() => root.unmount());
  }
});
