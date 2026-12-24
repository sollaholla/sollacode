import { describe, expect, it } from "vite-plus/test";

import { toolCallTimeoutMs, verificationWaitSeconds } from "./toolWaits.ts";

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
