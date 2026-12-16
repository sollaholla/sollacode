import { describe, expect, it } from "vite-plus/test";

import {
  advanceVibeLiveData,
  VIBE_FIRST_VALUE_WAIT_MS,
  VIBE_UP_TO_DATE_LINGER_MS,
  vibeLiveDataNextChangeAt,
  vibeLiveDataStatus,
  type VibeLiveDataInput,
  type VibeLiveDataTracker,
} from "./useVibeLiveDataStatus";

const KEY = "env-1:proj-1";

/** Feeds inputs in order, each at its own time, and returns the final tracker. */
function run(
  steps: ReadonlyArray<readonly [at: number, input: Partial<VibeLiveDataInput>]>,
  start: VibeLiveDataTracker | null = null,
): VibeLiveDataTracker {
  let tracker = start;
  for (const [at, input] of steps) {
    tracker = advanceVibeLiveData(
      tracker,
      { key: KEY, value: null, down: false, lossVisible: false, ...input },
      at,
    );
  }
  if (tracker === null) throw new Error("no steps");
  return tracker;
}

describe("advanceVibeLiveData before the first value", () => {
  it("keeps loading through a brief drop that recovers before the value arrives", () => {
    const waiting = run([
      [0, {}],
      [1_000, { down: true }],
      [2_000, {}],
    ]);
    expect(vibeLiveDataStatus(waiting)).toBe("loading");
    expect(vibeLiveDataStatus(run([[3_000, { value: {} }]], waiting))).toBe("live");
  });

  it("shows a link that keeps dropping 10 s into the wait, even while it is up", () => {
    const steps: Array<readonly [number, Partial<VibeLiveDataInput>]> = [[0, {}]];
    for (let at = 1_000; at < 9_000; at += 2_000) {
      steps.push([at, { down: true }], [at + 1_000, {}]);
    }
    const beforeMark = run(steps);
    expect(vibeLiveDataStatus(beforeMark)).toBe("loading");
    expect(vibeLiveDataNextChangeAt(beforeMark)).toBe(VIBE_FIRST_VALUE_WAIT_MS);

    const afterMark = run([[VIBE_FIRST_VALUE_WAIT_MS, {}]], beforeMark);
    expect(vibeLiveDataStatus(afterMark)).toBe("unreachable");
    expect(afterMark.drops).toBe(4);
    expect(vibeLiveDataNextChangeAt(afterMark)).toBeNull();
  });

  it("shows a first drop at once when the wait is already overdue", () => {
    const quiet = run([
      [0, {}],
      [VIBE_FIRST_VALUE_WAIT_MS, {}],
    ]);
    expect(vibeLiveDataStatus(quiet)).toBe("waiting");
    expect(vibeLiveDataStatus(run([[30_000, { down: true }]], quiet))).toBe("unreachable");
  });

  it("does not blame the link for a slow first value after a cold start", () => {
    // Still connecting when the page opens: not a drop.
    const connected = run([
      [0, { down: true }],
      [1_000, {}],
    ]);
    expect(connected.drops).toBe(0);
    const slow = run([[VIBE_FIRST_VALUE_WAIT_MS, {}]], connected);
    expect(vibeLiveDataStatus(slow)).toBe("waiting");
  });

  it("never returns to loading once a loss has shown", () => {
    const shown = run([
      [0, { down: true }],
      [3_000, { down: true, lossVisible: true }],
    ]);
    expect(vibeLiveDataStatus(shown)).toBe("unreachable");
    const recovered = run([[4_000, {}]], shown);
    expect(vibeLiveDataStatus(recovered)).toBe("waiting");
    const flapped = run(
      [
        [5_000, { down: true }],
        [6_000, {}],
        [VIBE_FIRST_VALUE_WAIT_MS, {}],
      ],
      recovered,
    );
    expect(vibeLiveDataStatus(flapped)).toBe("unreachable");
    const loaded = run([[11_000, { value: {} }]], flapped);
    expect(vibeLiveDataStatus(loaded)).toBe("live");
    expect(loaded.drops).toBe(0);
    expect(loaded.waitingSince).toBeNull();
  });

  it("starts over for another board", () => {
    const shown = run([[0, { down: true, lossVisible: true }]]);
    const other = advanceVibeLiveData(
      shown,
      { key: "env-1:proj-2", value: null, down: false, lossVisible: false },
      1_000,
    );
    expect(vibeLiveDataStatus(other)).toBe("loading");
    expect(other.key).toBe("env-1:proj-2");
  });
});

describe("advanceVibeLiveData with a value on screen", () => {
  it("marks it stale once the loss shows, until a newer value arrives, then lingers", () => {
    const first = {};
    const second = {};
    const live = run([[0, { value: first }]]);
    const dropping = run([[1_000, { value: first, down: true }]], live);
    expect(vibeLiveDataStatus(dropping)).toBe("live");

    const stale = run([[4_000, { value: first, down: true, lossVisible: true }]], dropping);
    expect(vibeLiveDataStatus(stale)).toBe("stale");

    // Reconnecting is not enough: the screen still shows the old value.
    const reconnected = run([[5_000, { value: first }]], stale);
    expect(vibeLiveDataStatus(reconnected)).toBe("stale");

    const updated = run([[6_000, { value: second }]], reconnected);
    expect(vibeLiveDataStatus(updated)).toBe("updated");
    expect(vibeLiveDataNextChangeAt(updated)).toBe(6_000 + VIBE_UP_TO_DATE_LINGER_MS);

    const lingering = run([[6_000 + VIBE_UP_TO_DATE_LINGER_MS - 1, { value: second }]], updated);
    expect(vibeLiveDataStatus(lingering)).toBe("updated");
    const settled = run([[6_000 + VIBE_UP_TO_DATE_LINGER_MS, { value: second }]], lingering);
    expect(vibeLiveDataStatus(settled)).toBe("live");
    expect(vibeLiveDataNextChangeAt(settled)).toBeNull();
  });

  it("goes stale again when the link drops during the linger", () => {
    const first = {};
    const second = {};
    const updated = run([
      [0, { value: first, down: true, lossVisible: true }],
      [1_000, { value: second }],
    ]);
    expect(vibeLiveDataStatus(updated)).toBe("updated");
    const staleAgain = run([[2_000, { value: second, down: true, lossVisible: true }]], updated);
    expect(vibeLiveDataStatus(staleAgain)).toBe("stale");
    expect(staleAgain.updatedUntil).toBeNull();
  });

  it("returns the same tracker for an ordinary new value, so it costs no render", () => {
    const tracker = run([[0, { value: {} }]]);
    expect(
      advanceVibeLiveData(tracker, { key: KEY, value: {}, down: false, lossVisible: false }, 5_000),
    ).toBe(tracker);
  });
});
