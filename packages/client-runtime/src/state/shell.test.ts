import type { ServerConfig } from "@t3tools/contracts";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/unstable/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import type { EnvironmentShellState } from "./shell.ts";
import {
  createAllEnvironmentShellsBootstrappedAtom,
  createEnvironmentServerConfigsAtom,
  createEnvironmentShellSummaryAtom,
} from "./shell.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const OTHER_ENVIRONMENT_ID = EnvironmentId.make("environment-2");

function environmentEntry(environmentId: EnvironmentId, label: string) {
  return {
    target: new PrimaryConnectionTarget({
      environmentId,
      label,
      httpBaseUrl: `https://${environmentId}.example.test`,
      wsBaseUrl: `wss://${environmentId}.example.test`,
    }),
    profile: Option.none(),
  };
}

function shellState(input: {
  readonly status: EnvironmentShellState["status"];
  readonly updatedAt?: string;
  readonly error?: string;
  readonly snapshotSequence?: number;
}): EnvironmentShellState {
  return {
    snapshot:
      input.updatedAt === undefined
        ? Option.none()
        : Option.some({
            snapshotSequence: input.snapshotSequence ?? 1,
            updatedAt: input.updatedAt,
            projects: [],
            threads: [],
          }),
    status: input.status,
    error: input.error === undefined ? Option.none() : Option.some(input.error),
  };
}

function makeHarness() {
  const shellStateAtoms = Atom.family((environmentId: EnvironmentId) =>
    Atom.make<EnvironmentShellState>(
      environmentId === ENVIRONMENT_ID
        ? shellState({
            status: "cached",
            updatedAt: "2026-06-01T00:00:00.000Z",
          })
        : shellState({
            status: "synchronizing",
            updatedAt: "2026-06-02T00:00:00.000Z",
            error: "Retrying.",
          }),
    ),
  );
  const configAtoms = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<ServerConfig | null>(null),
  );
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map([
      [ENVIRONMENT_ID, environmentEntry(ENVIRONMENT_ID, "Environment")],
      [OTHER_ENVIRONMENT_ID, environmentEntry(OTHER_ENVIRONMENT_ID, "Other environment")],
    ]),
  });
  const summaryAtom = createEnvironmentShellSummaryAtom({
    catalogValueAtom,
    shellStateValueAtom: shellStateAtoms,
  });
  const serverConfigsAtom = createEnvironmentServerConfigsAtom({
    catalogValueAtom,
    serverConfigValueAtom: configAtoms,
  });

  return {
    registry: AtomRegistry.make(),
    shellStateAtom: shellStateAtoms,
    configAtom: configAtoms,
    summaryAtom,
    serverConfigsAtom,
  };
}

describe("environment shell projections", () => {
  it("summarizes shell state and preserves identity when only irrelevant snapshot data changes", () => {
    const harness = makeHarness();
    const summary = harness.registry.get(harness.summaryAtom);

    expect(summary).toEqual({
      hasSnapshot: true,
      hasSynchronizingShell: true,
      hasCachedShell: true,
      hasLiveShell: false,
      firstError: "Retrying.",
      latestSnapshotUpdatedAt: "2026-06-02T00:00:00.000Z",
    });

    harness.registry.set(
      harness.shellStateAtom(ENVIRONMENT_ID),
      shellState({
        status: "cached",
        updatedAt: "2026-06-01T00:00:00.000Z",
        snapshotSequence: 2,
      }),
    );

    expect(harness.registry.get(harness.summaryAtom)).toBe(summary);
  });

  it("preserves server-config map identity until a config reference changes", () => {
    const harness = makeHarness();
    const empty = harness.registry.get(harness.serverConfigsAtom);
    const config = { cwd: "/repo" } as ServerConfig;

    harness.registry.set(harness.configAtom(ENVIRONMENT_ID), config);
    const withConfig = harness.registry.get(harness.serverConfigsAtom);

    expect(withConfig).not.toBe(empty);
    expect(withConfig.get(ENVIRONMENT_ID)).toBe(config);

    harness.registry.set(harness.configAtom(ENVIRONMENT_ID), config);
    expect(harness.registry.get(harness.serverConfigsAtom)).toBe(withConfig);
  });
});

const EMPTY_SHELL = shellState({ status: "empty" });
const LOADED_SHELL = shellState({ status: "live", updatedAt: "2026-06-01T00:00:00.000Z" });

function connectionState(
  phase: SupervisorConnectionState["phase"],
  attempt = 0,
): SupervisorConnectionState {
  return {
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: phase === "offline" ? "offline" : "online",
    phase,
    attempt,
  };
}

/** Records every value the flag takes, so a brief flip cannot go unnoticed. */
function makeBootstrapHarness(initialIds: ReadonlyArray<EnvironmentId>) {
  const registry = AtomRegistry.make();
  const catalog = (ids: ReadonlyArray<EnvironmentId>) =>
    AsyncResult.success({
      isReady: true,
      entries: new Map(ids.map((id) => [id, environmentEntry(id, id)])),
    });
  const catalogAtom = Atom.make(catalog(initialIds));
  const connectionAtoms = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make(AsyncResult.success(connectionState("connecting", 1))).pipe(Atom.keepAlive),
  );
  const shellAtoms = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<EnvironmentShellState>(EMPTY_SHELL).pipe(Atom.keepAlive),
  );
  const flagAtom = createAllEnvironmentShellsBootstrappedAtom({
    catalogAtom,
    connectionStateAtom: connectionAtoms,
    shellStateValueAtom: shellAtoms,
  });
  const changes: Array<boolean> = [];

  return {
    /** Every value since the flag was first read, starting with that one. */
    changes,
    start: () => {
      registry.subscribe(flagAtom, (value) => changes.push(value), { immediate: true });
    },
    setCatalog: (ids: ReadonlyArray<EnvironmentId>) => registry.set(catalogAtom, catalog(ids)),
    setConnection: (
      environmentId: EnvironmentId,
      phase: SupervisorConnectionState["phase"],
      attempt?: number,
    ) =>
      registry.set(
        connectionAtoms(environmentId),
        AsyncResult.success(connectionState(phase, attempt)),
      ),
    setNotReported: (environmentId: EnvironmentId) =>
      registry.set(connectionAtoms(environmentId), AsyncResult.success(AVAILABLE_CONNECTION_STATE)),
    loadShell: (environmentId: EnvironmentId) =>
      registry.set(shellAtoms(environmentId), LOADED_SHELL),
  };
}

describe("all environment shells bootstrapped", () => {
  it("stays ready through later retries of a computer that used up its first ones", () => {
    const harness = makeBootstrapHarness([ENVIRONMENT_ID]);
    harness.start();
    for (const attempt of [1, 2]) {
      harness.setConnection(ENVIRONMENT_ID, "connecting", attempt);
      harness.setConnection(ENVIRONMENT_ID, "backoff", attempt);
    }
    harness.setConnection(ENVIRONMENT_ID, "connecting", 3);
    expect(harness.changes).toEqual([false]);

    harness.setConnection(ENVIRONMENT_ID, "backoff", 3);
    expect(harness.changes).toEqual([false, true]);

    harness.setConnection(ENVIRONMENT_ID, "connecting", 4);
    harness.setConnection(ENVIRONMENT_ID, "backoff", 4);
    harness.setConnection(ENVIRONMENT_ID, "connecting", 5);
    // The attempt count starts over once the device has been offline.
    harness.setConnection(ENVIRONMENT_ID, "offline");
    harness.setConnection(ENVIRONMENT_ID, "connecting", 1);
    harness.setConnection(ENVIRONMENT_ID, "backoff", 1);
    expect(harness.changes).toEqual([false, true]);
  });

  it("waits for a computer added later, and for a lost one that connects", () => {
    const harness = makeBootstrapHarness([ENVIRONMENT_ID]);
    harness.start();
    harness.setConnection(ENVIRONMENT_ID, "backoff", 3);
    expect(harness.changes).toEqual([false, true]);

    // Until its first real state arrives, an added computer reads as available.
    harness.setNotReported(OTHER_ENVIRONMENT_ID);
    harness.setCatalog([ENVIRONMENT_ID, OTHER_ENVIRONMENT_ID]);
    expect(harness.changes).toEqual([false, true]);
    harness.setConnection(OTHER_ENVIRONMENT_ID, "connecting", 1);
    expect(harness.changes).toEqual([false, true, false]);
    harness.setConnection(OTHER_ENVIRONMENT_ID, "backoff", 1);
    harness.setConnection(OTHER_ENVIRONMENT_ID, "connecting", 2);
    harness.setConnection(OTHER_ENVIRONMENT_ID, "connected", 2);
    expect(harness.changes).toEqual([false, true, false]);
    harness.loadShell(OTHER_ENVIRONMENT_ID);
    expect(harness.changes).toEqual([false, true, false, true]);

    harness.setConnection(ENVIRONMENT_ID, "connecting", 4);
    expect(harness.changes).toEqual([false, true, false, true]);
    harness.setConnection(ENVIRONMENT_ID, "connected", 4);
    expect(harness.changes).toEqual([false, true, false, true, false]);
    harness.loadShell(ENVIRONMENT_ID);
    expect(harness.changes).toEqual([false, true, false, true, false, true]);
  });

  // The backoff after a drop carries the number of the attempt that connected.
  // The next attempt counts on from it, or is the second one again when the
  // connection held for 10 seconds.
  it("waits for a lost computer only while connected when its connections drop early", () => {
    const harness = makeBootstrapHarness([ENVIRONMENT_ID]);
    harness.start();
    harness.setConnection(ENVIRONMENT_ID, "backoff", 3);
    harness.setConnection(ENVIRONMENT_ID, "connecting", 4);
    harness.setConnection(ENVIRONMENT_ID, "connected", 4);
    expect(harness.changes).toEqual([false, true, false]);
    harness.setConnection(ENVIRONMENT_ID, "backoff", 4);
    expect(harness.changes).toEqual([false, true, false, true]);

    harness.setConnection(ENVIRONMENT_ID, "connecting", 5);
    expect(harness.changes).toEqual([false, true, false, true]);
    harness.setConnection(ENVIRONMENT_ID, "connected", 5);
    harness.setConnection(ENVIRONMENT_ID, "backoff", 5);
    expect(harness.changes).toEqual([false, true, false, true, false, true]);
  });

  it("keeps waiting through drops once a connection that held restarted the count", () => {
    const harness = makeBootstrapHarness([ENVIRONMENT_ID]);
    harness.start();
    harness.setConnection(ENVIRONMENT_ID, "backoff", 3);
    harness.setConnection(ENVIRONMENT_ID, "connecting", 4);
    harness.setConnection(ENVIRONMENT_ID, "connected", 4);
    harness.setConnection(ENVIRONMENT_ID, "backoff", 4);
    harness.setConnection(ENVIRONMENT_ID, "connecting", 2);
    expect(harness.changes).toEqual([false, true, false, true]);

    harness.setConnection(ENVIRONMENT_ID, "connected", 2);
    harness.setConnection(ENVIRONMENT_ID, "backoff", 2);
    harness.setConnection(ENVIRONMENT_ID, "connecting", 2);
    harness.setConnection(ENVIRONMENT_ID, "connected", 2);
    harness.setConnection(ENVIRONMENT_ID, "backoff", 2);
    harness.setConnection(ENVIRONMENT_ID, "connecting", 3);
    expect(harness.changes).toEqual([false, true, false, true, false]);
    harness.setConnection(ENVIRONMENT_ID, "backoff", 3);
    expect(harness.changes).toEqual([false, true, false, true, false, true]);
  });

  it("notices a computer giving up while an earlier one is still loading", () => {
    const harness = makeBootstrapHarness([ENVIRONMENT_ID, OTHER_ENVIRONMENT_ID]);
    harness.start();
    harness.setConnection(ENVIRONMENT_ID, "connected", 1);
    harness.setConnection(OTHER_ENVIRONMENT_ID, "backoff", 3);
    harness.setConnection(OTHER_ENVIRONMENT_ID, "connecting", 4);
    expect(harness.changes).toEqual([false]);

    harness.loadShell(ENVIRONMENT_ID);
    expect(harness.changes).toEqual([false, true]);
  });

  it("waits again for a computer that was removed and added back", () => {
    const harness = makeBootstrapHarness([ENVIRONMENT_ID]);
    harness.start();
    harness.setConnection(ENVIRONMENT_ID, "backoff", 3);
    harness.setCatalog([]);
    harness.setNotReported(ENVIRONMENT_ID);
    harness.setCatalog([ENVIRONMENT_ID]);
    expect(harness.changes).toEqual([false, true]);

    harness.setConnection(ENVIRONMENT_ID, "connecting", 1);
    expect(harness.changes).toEqual([false, true, false]);
  });

  it("stays ready while a computer that refused the sign-in is tried again", () => {
    const harness = makeBootstrapHarness([ENVIRONMENT_ID]);
    harness.start();
    harness.setConnection(ENVIRONMENT_ID, "blocked", 1);
    expect(harness.changes).toEqual([false, true]);

    harness.setConnection(ENVIRONMENT_ID, "connecting", 1);
    harness.setConnection(ENVIRONMENT_ID, "blocked", 1);
    expect(harness.changes).toEqual([false, true]);
  });
});
