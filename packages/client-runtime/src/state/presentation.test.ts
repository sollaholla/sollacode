// @effect-diagnostics globalDate:off - fake timers drive the display timestamp
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/unstable/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { createEnvironmentPresentationAtoms } from "./presentation.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-a");

function stateWith(phase: SupervisorConnectionState["phase"], attempt = 1) {
  return { ...AVAILABLE_CONNECTION_STATE, desired: true, phase, attempt };
}

function makeHarness() {
  const connectionState = Atom.make(AsyncResult.success(stateWith("connecting")));
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map([
      [
        ENVIRONMENT_ID,
        {
          target: new PrimaryConnectionTarget({
            environmentId: ENVIRONMENT_ID,
            label: "Studio Mac",
            httpBaseUrl: "https://example.test",
            wsBaseUrl: "wss://example.test",
          }),
          profile: Option.none(),
        },
      ],
    ]),
  });
  const atoms = createEnvironmentPresentationAtoms({
    catalogValueAtom,
    stateAtom: () => connectionState,
    serverConfigValueAtom: () => Atom.make(null),
  });
  const registry = AtomRegistry.make();
  const presentation = atoms.presentationAtom(ENVIRONMENT_ID);
  const unmount = registry.mount(presentation);
  return {
    unmount,
    set: (phase: SupervisorConnectionState["phase"], attempt?: number) =>
      registry.set(connectionState, AsyncResult.success(stateWith(phase, attempt))),
    connection: () => registry.get(presentation)?.connection,
  };
}

describe("environment presentation", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00.000Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("remembers when a live connection was lost, across reconnect attempts", () => {
    const harness = makeHarness();
    // The first connection has nothing to lose.
    expect(harness.connection()?.lostConnectionAt).toBeUndefined();

    harness.set("connected");
    expect(harness.connection()?.lostConnectionAt).toBeUndefined();

    vi.advanceTimersByTime(1_000);
    const lostAt = Date.now();
    harness.set("backoff");
    expect(harness.connection()).toMatchObject({ phase: "reconnecting", lostConnectionAt: lostAt });

    vi.advanceTimersByTime(2_000);
    harness.set("connecting", 2);
    expect(harness.connection()).toMatchObject({ phase: "reconnecting", lostConnectionAt: lostAt });

    harness.set("connected");
    expect(harness.connection()?.lostConnectionAt).toBeUndefined();
    harness.unmount();
  });

  it("does not stamp states that are shown at once", () => {
    const harness = makeHarness();
    harness.set("connected");
    harness.set("offline");
    expect(harness.connection()).toMatchObject({ phase: "offline" });
    expect(harness.connection()?.lostConnectionAt).toBeUndefined();
    harness.unmount();
  });
});
