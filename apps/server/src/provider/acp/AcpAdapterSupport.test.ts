import { describe, expect, it } from "vite-plus/test";
import * as EffectAcpErrors from "effect-acp/errors";
import { ProviderDriverKind, TurnId } from "@t3tools/contracts";

import {
  acpPermissionOutcome,
  addBoundedSetEntry,
  appendBoundedAcpTurnItem,
  mapAcpToAdapterError,
  setBoundedMapEntry,
  summarizeAcpPromptPartsForHistory,
} from "./AcpAdapterSupport.ts";

describe("AcpAdapterSupport", () => {
  it("maps ACP approval decisions to permission outcomes", () => {
    expect(acpPermissionOutcome("accept")).toBe("allow-once");
    expect(acpPermissionOutcome("acceptForSession")).toBe("allow-always");
    expect(acpPermissionOutcome("decline")).toBe("reject-once");
  });

  it("maps ACP request errors to provider adapter request errors", () => {
    const error = mapAcpToAdapterError(
      ProviderDriverKind.make("cursor"),
      "thread-1" as never,
      "session/prompt",
      new EffectAcpErrors.AcpRequestError({
        code: -32602,
        errorMessage: "Invalid params",
      }),
    );

    expect(error._tag).toBe("ProviderAdapterRequestError");
    expect(error.message).toContain("Invalid params");
  });

  it("strips raw base64 blobs from retained ACP turn history and bounds turn count", () => {
    const base64Image = Buffer.from("pixel-data-payload").toString("base64");
    const summary = summarizeAcpPromptPartsForHistory([
      { type: "text", text: "inspect" },
      { type: "image", data: base64Image, mimeType: "image/png" },
    ]);
    expect(JSON.stringify(summary)).not.toContain(base64Image);
    expect(summary).toEqual([
      { type: "text", text: "inspect" },
      { type: "image", mimeType: "image/png", byteLength: Buffer.byteLength("pixel-data-payload") },
    ]);

    const turns: Array<{ id: TurnId; items: Array<unknown> }> = [];
    for (let i = 1; i <= 5; i += 1) {
      appendBoundedAcpTurnItem(
        turns,
        TurnId.make(`turn-${i}`),
        [{ type: "image", data: base64Image, mimeType: "image/png" }],
        { stopReason: "end_turn" },
        3,
      );
    }
    expect(turns.map((t) => t.id)).toEqual(["turn-3", "turn-4", "turn-5"]);
    expect(JSON.stringify(turns)).not.toContain(base64Image);
  });

  it("bounds per-session tracker sets and maps in FIFO order", () => {
    const set = new Set<string>();
    addBoundedSetEntry(set, "a", 2);
    addBoundedSetEntry(set, "b", 2);
    addBoundedSetEntry(set, "c", 2);
    expect([...set]).toEqual(["b", "c"]);

    const map = new Map<string, number>();
    setBoundedMapEntry(map, "k1", 1, 2);
    setBoundedMapEntry(map, "k2", 2, 2);
    setBoundedMapEntry(map, "k3", 3, 2);
    expect([...map.entries()]).toEqual([
      ["k2", 2],
      ["k3", 3],
    ]);
  });
});
