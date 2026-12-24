import { describe, expect, it } from "vite-plus/test";

import {
  capToolCallWait,
  MAX_TOOL_CALL_TIMEOUT_MS,
  readToolCallLimits,
  SUBMIT_WORK_DEFAULT_WAIT_SECONDS,
  toolCallDeadlineMs,
  toolCallLimitHeaders,
  toolCallTimeoutMs,
  verificationWaitSeconds,
} from "./toolWaits.ts";

const run = (args: Record<string, unknown>) =>
  toolCallTimeoutMs("vibe_verification", { action: "run", argv: ["node", "--test"], ...args });

describe("toolCallTimeoutMs", () => {
  it("allows a runner call the wait it asks for, plus time for the work around it", () => {
    expect(run({ waitSeconds: 240 })).toBe(285_000);
    expect(run({ waitSeconds: 100 })).toBe(145_000);
    expect(
      toolCallTimeoutMs("vibe_verification", { action: "get", receiptId: "r", waitSeconds: 90 }),
    ).toBe(135_000);
    expect(
      toolCallTimeoutMs("vibe_verification", { action: "run", commandId: "c", waitSeconds: 90 }),
    ).toBe(135_000);
  });

  it("covers the wait a tool applies when the call names none", () => {
    expect(run({})).toBe(165_000);
    expect(toolCallTimeoutMs("workspace_consult", { action: "ask" })).toBe(105_000);
    expect(toolCallTimeoutMs("vibe_submit_work", { summary: "Done." })).toBe(85_000);
    expect(toolCallTimeoutMs("vibe_submit_work", { waitSeconds: 240 })).toBe(285_000);
  });

  it("keeps the client's own limit for every call that does not ask to wait", () => {
    expect(run({ waitSeconds: 0 })).toBeUndefined();
    expect(run({ waitSeconds: 15 })).toBeUndefined();
    for (const [name, args] of [
      ["vibe_verification", { action: "list", waitSeconds: 240 }],
      ["vibe_verification", { action: "get", receiptId: "r" }],
      ["vibe_verification", { action: "run", commandId: "c" }],
      ["workspace_consult", { action: "ask", waitMs: 0 }],
      ["workspace_consult", { action: "read_thread", waitMs: 120_000 }],
      ["preview_open", { waitSeconds: 240, waitMs: 240_000 }],
    ] as const)
      expect(toolCallTimeoutMs(name, args)).toBeUndefined();
    expect(toolCallTimeoutMs("preview_open")).toBeUndefined();
  });

  it("clamps bad and huge waits, below the 300 seconds after which fetch drops a response", () => {
    for (const waitSeconds of [300, 9_999, Number.POSITIVE_INFINITY, "600"])
      expect(run({ waitSeconds })).toBe(285_000);
    for (const waitSeconds of ["soon", null, {}, Number.NaN])
      expect(run({ waitSeconds })).toBe(165_000);
    expect(run({ waitSeconds: -5 })).toBeUndefined();
    expect(toolCallTimeoutMs("workspace_consult", { action: "ask", waitMs: "120000.0" })).toBe(
      165_000,
    );
    expect(toolCallTimeoutMs("workspace_consult", { action: "ask", waitMs: 1e9 })).toBe(165_000);
  });
});

describe("verificationWaitSeconds", () => {
  it("waits only when asked, in whole seconds, up to the limit", () => {
    expect(verificationWaitSeconds(undefined)).toBe(0);
    expect(verificationWaitSeconds(undefined, 120)).toBe(120);
    expect(verificationWaitSeconds(0, 120)).toBe(0);
    expect(verificationWaitSeconds(12.9)).toBe(12);
    expect(verificationWaitSeconds(300)).toBe(240);
  });
});

describe("capToolCallWait", () => {
  const argv = ["node", "--test"];

  it("shortens a wait to fit the client's limit, named or by default", () => {
    expect(
      capToolCallWait(
        "vibe_verification",
        { action: "run", commandId: "unit", waitSeconds: 240 },
        60_000,
      ),
    ).toEqual({ action: "run", commandId: "unit", waitSeconds: 40 });
    expect(capToolCallWait("vibe_verification", { action: "run", argv }, 60_000)).toEqual({
      action: "run",
      argv,
      waitSeconds: 40,
    });
    expect(capToolCallWait("vibe_submit_work", { waitSeconds: 240 }, 240_000)).toEqual({
      waitSeconds: 220,
    });
    expect(capToolCallWait("workspace_consult", { action: "ask" }, 60_000)).toEqual({
      action: "ask",
      waitMs: 40_000,
    });
  });

  it("returns the same arguments without a limit or when the wait fits", () => {
    const long = { action: "run", argv, waitSeconds: 240 };
    expect(capToolCallWait("vibe_verification", long, undefined)).toBe(long);
    expect(capToolCallWait("vibe_verification", long, 6_000_000)).toBe(long);
    for (const args of [
      { action: "list", waitSeconds: 240 },
      { action: "get", receiptId: "r" },
      { action: "run", argv, waitSeconds: 40 },
    ])
      expect(capToolCallWait("vibe_verification", args, 60_000)).toBe(args);
    const handIn = { summary: "Done." };
    expect(capToolCallWait("vibe_submit_work", handIn, 60_000)).toBe(handIn);
    expect(SUBMIT_WORK_DEFAULT_WAIT_SECONDS).toBe(40);
  });

  it("never turns a wait into a send-only ask, or a send-only ask into a wait", () => {
    const sendOnly = { action: "ask", waitMs: 0 };
    expect(capToolCallWait("workspace_consult", sendOnly, 60_000)).toBe(sendOnly);
    expect(capToolCallWait("workspace_consult", { action: "ask" }, 5)).toEqual({
      action: "ask",
      waitMs: 1_000,
    });
    expect(capToolCallWait("vibe_submit_work", {}, 20_000)).toEqual({ waitSeconds: 1 });
  });
});

describe("toolCallDeadlineMs", () => {
  it("is the usual time, or later for a call that asked to wait", () => {
    expect(toolCallDeadlineMs("preview_open", undefined, 60_000)).toBe(60_000);
    expect(toolCallDeadlineMs("vibe_verification", { action: "list" }, 180_000)).toBe(180_000);
    const run = { action: "run", commandId: "unit", waitSeconds: 240 };
    expect(toolCallDeadlineMs("vibe_verification", run, 60_000)).toBe(MAX_TOOL_CALL_TIMEOUT_MS);
    expect(toolCallDeadlineMs("vibe_verification", run, 180_000)).toBe(MAX_TOOL_CALL_TIMEOUT_MS);
    expect(toolCallDeadlineMs("workspace_consult", { action: "ask" }, 180_000)).toBe(180_000);
  });
});

describe("tool call limit headers", () => {
  it("reads back what it writes", () => {
    for (const limits of [
      { limitMs: 60_000, usualMs: undefined },
      { limitMs: undefined, usualMs: 180_000 },
      { limitMs: 120_000, usualMs: 180_000 },
    ])
      expect(readToolCallLimits(toolCallLimitHeaders(limits))).toEqual(limits);
    expect(toolCallLimitHeaders({})).toEqual({});
  });

  it("ignores anything that is not a sane whole number of milliseconds", () => {
    const [name] = Object.keys(toolCallLimitHeaders({ limitMs: 1 }));
    for (const value of [
      "",
      "0",
      "-5",
      "60s",
      "6e4",
      "60000.5",
      " 60000",
      "86400001",
      "9".repeat(40),
    ])
      expect(readToolCallLimits({ [name!]: value }).limitMs).toBeUndefined();
    expect(readToolCallLimits({}).limitMs).toBeUndefined();
  });
});
