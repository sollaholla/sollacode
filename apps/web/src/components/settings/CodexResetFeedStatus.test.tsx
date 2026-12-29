// @vitest-environment happy-dom
import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  TrimmedNonEmptyString,
  type CodexResetFeedStatus as CodexResetFeedStatusModel,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  status: null as CodexResetFeedStatusModel | null,
  listeners: new Set<() => void>(),
  checkNow: vi.fn(),
}));

vi.mock("@effect/atom-react", async () => {
  const React = await import("react");
  return {
    useAtomValue: () =>
      React.useSyncExternalStore(
        (listener) => {
          fixture.listeners.add(listener);
          return () => fixture.listeners.delete(listener);
        },
        () => fixture.status,
      ),
  };
});
vi.mock("../../state/server", () => ({
  primaryCodexResetFeedStatusAtom: {},
  serverEnvironment: { checkCodexResetFeed: {} },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => fixture.checkNow }));

import { CodexResetFeedStatus } from "./CodexResetFeedStatus";

const MANUAL_ERROR = "Manual check failed.";
const BEFORE = IsoDateTime.make("2026-12-29T10:00:00.000Z");
const AFTER = IsoDateTime.make("2026-12-29T10:05:00.000Z");
const CONFIG = { resetFeedEnabled: true, resetFeedHandle: "OpenAI" };
const ENVIRONMENT_ID = EnvironmentId.make("primary");

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;

function makeStatus(overrides: Partial<CodexResetFeedStatusModel> = {}): CodexResetFeedStatusModel {
  return {
    state: "ok",
    handles: [TrimmedNonEmptyString.make("OpenAI")],
    consecutiveFailures: NonNegativeInt.make(0),
    ...overrides,
  };
}

/** Publishes a live status the way a background check does. */
async function publish(status: CodexResetFeedStatusModel) {
  await act(async () => {
    fixture.status = status;
    for (const listener of fixture.listeners) listener();
  });
}

async function pressCheckNow() {
  const button = container.querySelector("button");
  if (!button) throw new Error("Missing Check now button");
  await act(async () => button.click());
}

function failManualCheck() {
  return AsyncResult.failure(Cause.fail(new Error(MANUAL_ERROR)));
}

function alertText() {
  return container.querySelector('[role="alert"]')?.textContent ?? null;
}

function cardState() {
  return container
    .querySelector('[data-testid="codex-reset-feed-status"]')
    ?.getAttribute("data-state");
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.status = makeStatus({ lastCheckedAt: BEFORE });
  fixture.checkNow.mockImplementation(async () => failManualCheck());
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <CodexResetFeedStatus providerEnabled config={CONFIG} environmentId={ENVIRONMENT_ID} />,
    ),
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  fixture.listeners.clear();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it("removes a failed manual check's error once a later background check succeeds", async () => {
  await pressCheckNow();
  expect(alertText()).toBe(MANUAL_ERROR);

  await publish(makeStatus({ lastCheckedAt: AFTER }));
  expect(cardState()).toBe("ok");
  expect(alertText()).toBeNull();

  // A server restart or handle change drops the check time; the old error must not return.
  await publish(makeStatus({ state: "idle" }));
  expect(cardState()).toBe("idle");
  expect(alertText()).toBeNull();
});

it("removes the error when the first check ever recorded follows the failure", async () => {
  await publish(makeStatus({ state: "idle" }));
  await pressCheckNow();
  expect(alertText()).toBe(MANUAL_ERROR);

  await publish(makeStatus({ lastCheckedAt: AFTER }));
  expect(alertText()).toBeNull();
});

it("keeps the error while no newer check has finished", async () => {
  await pressCheckNow();

  await publish(makeStatus({ lastCheckedAt: BEFORE }));
  expect(cardState()).toBe("ok");
  expect(alertText()).toBe(MANUAL_ERROR);

  await publish(makeStatus({ state: "idle" }));
  expect(alertText()).toBe(MANUAL_ERROR);
});

it("shows the newer background check's own error when that check fails too", async () => {
  await pressCheckNow();

  await publish(
    makeStatus({
      state: "error",
      lastCheckedAt: AFTER,
      lastError: TrimmedNonEmptyString.make("Feed source timed out."),
      consecutiveFailures: NonNegativeInt.make(1),
    }),
  );
  expect(cardState()).toBe("error");
  expect(alertText()).toBe("Feed source timed out.");
});

it("shows the error when a background check landed before the manual check failed", async () => {
  let finish: (result: ReturnType<typeof failManualCheck>) => void = () => {};
  fixture.checkNow.mockImplementation(
    () =>
      new Promise<ReturnType<typeof failManualCheck>>((resolve) => {
        finish = resolve;
      }),
  );
  await pressCheckNow();
  await publish(makeStatus({ lastCheckedAt: AFTER }));
  expect(alertText()).toBeNull();

  await act(async () => finish(failManualCheck()));
  expect(alertText()).toBe(MANUAL_ERROR);
});
