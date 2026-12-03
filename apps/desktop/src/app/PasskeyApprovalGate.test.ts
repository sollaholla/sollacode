import { describe, expect, it } from "vite-plus/test";

import { PasskeyApprovalGate } from "./PasskeyApprovalGate.ts";

describe("PasskeyApprovalGate", () => {
  it("auto-approves when interactive passkey approval is disabled", async () => {
    const gate = new PasskeyApprovalGate();
    expect(gate.isRequired()).toBe(false);
    const approved = await gate.requestApproval({
      rpId: "github.com",
      operation: "get",
      accountName: "dev@example.com",
    });
    expect(approved).toBe(true);
  });

  it("blocks until a listener resolves the verification request when enabled", async () => {
    const gate = new PasskeyApprovalGate();
    gate.setRequired(true);

    const received: string[] = [];
    const unsubscribe = gate.subscribe((request) => {
      received.push(request.requestId);
      expect(request.rpId).toBe("example.com");
      expect(request.operation).toBe("get");
      gate.resolveApproval(request.requestId, true);
    });

    const approved = await gate.requestApproval({
      rpId: "example.com",
      operation: "get",
      accountName: "alice",
    });
    unsubscribe();

    expect(approved).toBe(true);
    expect(received).toHaveLength(1);
  });

  it("returns false when denied or when no coordinator listener is attached", async () => {
    const gate = new PasskeyApprovalGate();
    gate.setRequired(true);

    expect(await gate.requestApproval({ rpId: "example.com", operation: "create" })).toBe(false);

    const unsubscribe = gate.subscribe((request) => {
      gate.resolveApproval(request.requestId, false);
    });
    const result = await gate.requestApproval({ rpId: "example.com", operation: "get" });
    unsubscribe();
    expect(result).toBe(false);
  });
});
