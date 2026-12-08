// @vitest-environment happy-dom

import { EnvironmentId, type MessagesOverview } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  saveRules: vi.fn(),
}));

vi.mock("../../../state/use-atom-command", () => ({
  useAtomCommand: () => mocks.saveRules,
}));

import { webAgentMessagesController } from "../../../state/agentMessagesStore";
import { RulesSection } from "./MessagesContactsAndRulesSections";

const macEnvId = EnvironmentId.make("mac-1");

function makeOverview(rules: string): MessagesOverview {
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
      rules,
      updatedAt: null,
    },
    agents: [],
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
  mocks.saveRules.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("RulesSection", () => {
  it("serializes rapid preset clicks without losing toggles and discards stale post-reset commits", async () => {
    const firstSave = deferred<{ _tag: "Success"; value: MessagesOverview }>();
    const secondSave = deferred<{ _tag: "Success"; value: MessagesOverview }>();
    mocks.saveRules.mockReturnValueOnce(firstSave.promise).mockReturnValueOnce(secondSave.promise);

    const setOverview = vi.fn();
    act(() =>
      root.render(<RulesSection commands={{ environmentId: macEnvId, setOverview }} rules="" />),
    );

    const heading = container.querySelector("h2#messages-rules");
    expect(heading?.textContent).toBe("Rules");

    const buttons = container.querySelectorAll<HTMLButtonElement>(
      '[role="group"][aria-label="Common rules"] button',
    );
    expect(buttons.length).toBeGreaterThanOrEqual(2);
    // Icons must keep shrink-0 so wrapped multi-line mobile pills never squish them.
    for (const svg of container.querySelectorAll('[role="group"][aria-label="Common rules"] svg')) {
      expect(svg.getAttribute("class") ?? "").toContain("shrink-0");
    }

    // Rapidly click preset 0, then preset 1 before the first RPC settles.
    act(() => {
      buttons[0]?.click();
    });
    act(() => {
      buttons[1]?.click();
    });

    expect(mocks.saveRules).toHaveBeenCalledTimes(1);
    const firstPayload = mocks.saveRules.mock.calls[0]?.[0]?.input?.rules as string;
    expect(firstPayload).toBe("Keep texts short and friendly.");

    // First save resolves -> queued second save fires with BOTH rules intact.
    firstSave.resolve({ _tag: "Success", value: makeOverview(firstPayload) });
    await flushMicrotasks();

    expect(mocks.saveRules).toHaveBeenCalledTimes(2);
    const secondPayload = mocks.saveRules.mock.calls[1]?.[0]?.input?.rules as string;
    expect(secondPayload).toContain("Keep texts short and friendly.");
    expect(secondPayload).toContain(
      "Ask me before agreeing to plans, money or anything I'd have to do.",
    );
    // Intermediate stale overview is not committed while a newer write is pending.
    expect(setOverview).not.toHaveBeenCalled();

    // Resetting the controller before the second save settles must discard the stale commit.
    webAgentMessagesController.reset();
    secondSave.resolve({ _tag: "Success", value: makeOverview(secondPayload) });
    await flushMicrotasks();
    expect(setOverview).not.toHaveBeenCalled();
  });

  it("persists a rapid ON -> OFF undo while the first save is still in flight", async () => {
    const firstSave = deferred<{ _tag: "Success"; value: MessagesOverview }>();
    const secondSave = deferred<{ _tag: "Success"; value: MessagesOverview }>();
    mocks.saveRules.mockReturnValueOnce(firstSave.promise).mockReturnValueOnce(secondSave.promise);

    const setOverview = vi.fn();
    act(() =>
      root.render(<RulesSection commands={{ environmentId: macEnvId, setOverview }} rules="" />),
    );

    const firstButton = container.querySelectorAll<HTMLButtonElement>(
      '[role="group"][aria-label="Common rules"] button',
    )[0]!;

    // Toggle preset ON (starts RPC #1), then immediately toggle OFF before RPC #1 resolves.
    act(() => {
      firstButton.click();
    });
    expect(mocks.saveRules).toHaveBeenCalledTimes(1);
    expect(firstButton.getAttribute("aria-pressed")).toBe("true");

    act(() => {
      firstButton.click();
    });
    expect(firstButton.getAttribute("aria-pressed")).toBe("false");

    // Simulate a background poll re-rendering with the old server rules while RPC #1 is in flight.
    act(() =>
      root.render(<RulesSection commands={{ environmentId: macEnvId, setOverview }} rules="" />),
    );

    // RPC #1 succeeds -> queued undo RPC #2 MUST fire with empty rules.
    const firstPayload = mocks.saveRules.mock.calls[0]?.[0]?.input?.rules as string;
    firstSave.resolve({ _tag: "Success", value: makeOverview(firstPayload) });
    await flushMicrotasks();

    expect(mocks.saveRules).toHaveBeenCalledTimes(2);
    expect(mocks.saveRules.mock.calls[1]?.[0]?.input?.rules).toBe("");

    secondSave.resolve({ _tag: "Success", value: makeOverview("") });
    await flushMicrotasks();

    expect(setOverview).toHaveBeenCalledTimes(1);
    expect(setOverview).toHaveBeenCalledWith(makeOverview(""));
    expect(firstButton.getAttribute("aria-pressed")).toBe("false");
  });

  it("commits the last successful overview when a queued second save fails", async () => {
    const firstSave = deferred<{ _tag: "Success"; value: MessagesOverview }>();
    const secondSave = deferred<{ _tag: "Failure"; cause: Cause.Cause<Error> }>();
    mocks.saveRules.mockReturnValueOnce(firstSave.promise).mockReturnValueOnce(secondSave.promise);

    let currentRules = "";
    const setOverview = vi.fn((overview: MessagesOverview) => {
      currentRules = overview.bridge.rules;
      root.render(
        <RulesSection commands={{ environmentId: macEnvId, setOverview }} rules={currentRules} />,
      );
    });
    act(() =>
      root.render(
        <RulesSection commands={{ environmentId: macEnvId, setOverview }} rules={currentRules} />,
      ),
    );

    const buttons = container.querySelectorAll<HTMLButtonElement>(
      '[role="group"][aria-label="Common rules"] button',
    );
    act(() => {
      buttons[0]?.click();
    });
    act(() => {
      buttons[1]?.click();
    });

    const firstPayload = mocks.saveRules.mock.calls[0]?.[0]?.input?.rules as string;
    const firstOverview = makeOverview(firstPayload);
    firstSave.resolve({ _tag: "Success", value: firstOverview });
    await flushMicrotasks();

    expect(mocks.saveRules).toHaveBeenCalledTimes(2);

    secondSave.resolve({
      _tag: "Failure",
      cause: Cause.fail(new Error("Network down")),
    });
    await flushMicrotasks();

    // Store and UI must reflect RPC #1's committed state instead of rolling back to "".
    expect(setOverview).toHaveBeenCalledWith(firstOverview);
    expect(buttons[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(buttons[1]?.getAttribute("aria-pressed")).toBe("false");
    expect(container.textContent).toContain("Network down");
  });
});
