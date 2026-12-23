// @vitest-environment happy-dom
import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  IsoDateTime,
  ThreadId,
  VIBE_STEER_THREAD_ID_PREFIX,
  type VibeBoardSteeringState,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { VibeBoardSteeringThreadShell } from "./VibeBoardSteerControl";

const shellAtom = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: { threadShellAtom: () => shellAtom.current },
}));

import { useBoardSteeringActive } from "./useBoardSteeringActive";

const NOW = Date.parse("2026-12-15T10:00:30.000Z");
const STARTED_AT = "2026-12-15T10:00:00.000Z";
const STEERING: VibeBoardSteeringState = {
  active: true,
  threadId: ThreadId.make(`${VIBE_STEER_THREAD_ID_PREFIX}proj-1`),
  startedAt: IsoDateTime.make(STARTED_AT),
  promptSummary: "Tidy the queue",
};
const RUNNING: VibeBoardSteeringThreadShell = {
  archivedAt: null,
  session: { status: "running", activeTurnId: "turn-1" },
  latestTurn: { state: "running", startedAt: STARTED_AT, completedAt: null },
};
const FINISHED: VibeBoardSteeringThreadShell = {
  archivedAt: null,
  session: { status: "ready", activeTurnId: null },
  latestTurn: {
    state: "completed",
    startedAt: STARTED_AT,
    completedAt: "2026-12-15T10:00:20.000Z",
  },
};

let shell: Atom.Writable<VibeBoardSteeringThreadShell | null>;
let registry: AtomRegistry.AtomRegistry;
let root: Root;
let renders: Array<boolean>;

function Probe({ steering }: { readonly steering: VibeBoardSteeringState | null }) {
  renders.push(useBoardSteeringActive(EnvironmentId.make("env-1"), steering));
  return null;
}
const render = (steering: VibeBoardSteeringState | null) =>
  act(async () =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <Probe steering={steering} />
      </RegistryContext.Provider>,
    ),
  );
const publish = (next: VibeBoardSteeringThreadShell | null) =>
  act(async () => registry.set(shell, next));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ now: NOW });
  shell = Atom.make<VibeBoardSteeringThreadShell | null>(RUNNING);
  shellAtom.current = shell;
  registry = AtomRegistry.make();
  root = createRoot(document.createElement("div"));
  renders = [];
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});

it("re-renders when the run ends or restarts, not on its tool calls", async () => {
  await render(STEERING);
  for (let call = 0; call < 10; call += 1) await publish({ ...RUNNING });
  expect(renders).toEqual([true]);
  await publish(FINISHED);
  expect(renders).toEqual([true, false]);
  await publish({ ...RUNNING });
  expect(renders).toEqual([true, false, true]);
});

it("lets the clock end a run whose background work went quiet, without re-rendering every minute", async () => {
  await render(STEERING);
  await publish({
    ...FINISHED,
    backgroundTasks: { count: 1, startedAt: STARTED_AT, lastActivityAt: STARTED_AT },
  });
  await act(async () => vi.advanceTimersByTime(2 * 60_000));
  expect(renders).toEqual([true]);
  await act(async () => vi.advanceTimersByTime(24 * 60 * 60_000));
  expect(renders).toEqual([true, false]);
});

it("follows the board's own answer while the chat is unknown, and is off with no run", async () => {
  await publish(null);
  await render(STEERING);
  await render({ ...STEERING, active: false });
  await render(null);
  expect(renders).toEqual([true, false, false]);
});
