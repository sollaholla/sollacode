import { describe, expect, it } from "vite-plus/test";

import {
  CONNECT_DEADLINE_MS,
  initialRecoveryState,
  isLostPageLoad,
  mainWindowStatus,
  rendererLossReason,
  resolveReloadTarget,
  stepRecovery,
  type RecoveryEvent,
  type RecoveryState,
} from "./MainWindowRecovery.logic.ts";

function run(events: ReadonlyArray<RecoveryEvent>, from?: RecoveryState) {
  let state = from ?? initialRecoveryState(true, 0);
  const actions: string[] = [];
  for (const event of events) {
    const step = stepRecovery(state, event, 0);
    state = step.state;
    actions.push(...step.actions.map((action) => action.type));
  }
  return { state, actions };
}

const report = (
  connection: Extract<RecoveryEvent, { readonly type: "connection-reported" }>["connection"],
): RecoveryEvent => ({ type: "connection-reported", connection });
const serverRestart = [{ type: "server-not-ready" }, { type: "server-ready" }] as const;
const crash = { type: "page-lost", reason: "crashed" } as const;

describe("main window recovery decisions", () => {
  it("gives a page that says it is offline no deadline until it tries again", () => {
    const offline = run([...serverRestart, report("offline")]);
    expect(offline.state.phase).toBe("awaiting-reconnect");
    expect(offline.actions.at(-1)).toBe("clear-timer");
    expect(stepRecovery(offline.state, report("waiting"), 0).actions).toEqual([
      { type: "set-timer", delayMs: CONNECT_DEADLINE_MS },
    ]);
  });

  it("reloads a refused page once and then leaves the page's own message up", () => {
    const { state, actions } = run([
      ...serverRestart,
      report("blocked"),
      { type: "timer-fired" },
      { type: "timer-fired" },
      { type: "page-committed" },
      report("blocked"),
    ]);
    expect(actions.filter((action) => action === "reload")).toHaveLength(1);
    expect(actions).not.toContain("show-overlay");
    expect(state.phase).toBe("idle");
  });

  it("ignores the old page while a reload replaces it", () => {
    const reloading = run([crash, { type: "timer-fired" }]).state;
    expect(run([report("connected")], reloading).state.phase).toBe("reloading");
    expect(run([{ type: "page-committed" }, report("connected")], reloading).state.phase).toBe(
      "idle",
    );
  });

  it("doesn't count an attempt that the server cut short", () => {
    const reloading = run([crash, { type: "timer-fired" }]).state;
    expect(reloading.attempts).toBe(1);
    expect(run([{ type: "server-not-ready" }], reloading).state.attempts).toBe(0);
  });

  it("reports why the page was lost, not the symptoms that followed", () => {
    const { state } = run([
      { type: "page-lost", reason: "out-of-memory" },
      { type: "timer-fired" },
      { type: "page-lost", reason: "load-failed" },
    ]);
    expect(mainWindowStatus(state)).toEqual({
      state: "reloading",
      sinceUnixMs: 0,
      reason: "out-of-memory",
    });
  });

  it("leaves a healthy window alone however it is opened", () => {
    const { actions } = run([report("connected"), { type: "activated" }, { type: "server-ready" }]);
    expect(actions).toEqual(["clear-timer", "close-overlay"]);
  });

  it("tells a loss from a clean exit and a replaced navigation", () => {
    expect(rendererLossReason("clean-exit")).toBeNull();
    expect(rendererLossReason("oom")).toBe("out-of-memory");
    expect(rendererLossReason("killed")).toBe("crashed");
    expect(isLostPageLoad(-3)).toBe(false);
    expect(isLostPageLoad(-102)).toBe(true);
  });

  it("keeps the open chat, and asks to resume work only until a page has connected", () => {
    const target = (currentUrl: string, everConnected: boolean) =>
      resolveReloadTarget({
        currentUrl,
        applicationUrl: "sollacode://app/?solla_auto_resume=1",
        everConnected,
      });
    expect(target("sollacode://app/#/chat/1", true)).toEqual({ type: "in-place" });
    expect(target("sollacode://app/?solla_auto_resume=1", false)).toEqual({ type: "in-place" });
    expect(target("sollacode://app/?solla_auto_resume=1#/chat/1", true)).toEqual({
      type: "address",
      url: "sollacode://app/#/chat/1",
    });
    // A window whose first load failed may have no address yet.
    expect(target("", false)).toEqual({
      type: "address",
      url: "sollacode://app/?solla_auto_resume=1",
    });
    expect(target("https://example.com/", true)).toEqual({
      type: "address",
      url: "sollacode://app/",
    });
  });
});
