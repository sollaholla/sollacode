import { assert, describe, it } from "@effect/vitest";

import { shouldPersistServerEffectSpan } from "./Observability.ts";

describe("server local trace filtering", () => {
  it("drops fast successful SQL spans while retaining slow and failed work", () => {
    assert.isFalse(
      shouldPersistServerEffectSpan({
        name: "sql.execute",
        durationMs: 2,
        exit: { _tag: "Success" },
      }),
    );
    assert.isTrue(
      shouldPersistServerEffectSpan({
        name: "sql.execute",
        durationMs: 125,
        exit: { _tag: "Success" },
      }),
    );
    assert.isTrue(
      shouldPersistServerEffectSpan({
        name: "sql.execute",
        durationMs: 2,
        exit: { _tag: "Failure", cause: "database unavailable" },
      }),
    );
  });

  it("drops fast successful per-message spans but keeps failed ones", () => {
    assert.isFalse(
      shouldPersistServerEffectSpan({
        name: "handleSdkMessage",
        durationMs: 0.1,
        exit: { _tag: "Success" },
      }),
    );
    assert.isTrue(
      shouldPersistServerEffectSpan({
        name: "handleSdkMessage",
        durationMs: 0.1,
        exit: { _tag: "Failure", cause: "malformed message" },
      }),
    );
  });

  it("drops fast per-event projection and reactor spans, keeping slow ones", () => {
    for (const name of [
      "processDomainEvent",
      "sql.transaction",
      "WebPush.onEvent",
      "AgentMode.onEvent",
    ]) {
      assert.isFalse(
        shouldPersistServerEffectSpan({ name, durationMs: 3, exit: { _tag: "Success" } }),
        name,
      );
    }
    assert.isTrue(
      shouldPersistServerEffectSpan({
        name: "AgentCalls.onEvent",
        durationMs: 240,
        exit: { _tag: "Success" },
      }),
    );
  });

  it("retains startup and normal operational spans", () => {
    assert.isTrue(
      shouldPersistServerEffectSpan({
        name: "server.startup.database",
        durationMs: 1,
        exit: { _tag: "Success" },
      }),
    );
    assert.isTrue(
      shouldPersistServerEffectSpan({
        name: "orchestration.command.thread.turn.start",
        durationMs: 1,
        exit: { _tag: "Success" },
      }),
    );
  });
});
