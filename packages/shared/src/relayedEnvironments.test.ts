import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeRemoteThreadId, parseRemoteThreadId } from "./relayedEnvironments.ts";

describe("relayedEnvironments remote thread ids", () => {
  it("round-trips valid environment ids including reserved URI characters", () => {
    const envId = EnvironmentId.make("studio:mac/primary");
    const threadId = ThreadId.make("thread-123");
    const encoded = makeRemoteThreadId(envId, threadId, 2);

    expect(parseRemoteThreadId(encoded)).toEqual({
      environmentId: envId,
      threadId,
      upstreamDepth: 2,
    });
  });

  it("returns null for local ids and malformed percent-encodings instead of throwing", () => {
    expect(parseRemoteThreadId("thread-local-1")).toBeNull();
    expect(parseRemoteThreadId("remote:%E0%A4%A:0:thread-1")).toBeNull();
    expect(parseRemoteThreadId("remote:%ZZ:1:thread-1")).toBeNull();
    expect(parseRemoteThreadId("remote:%20%20:0:thread-1")).toBeNull();
    expect(parseRemoteThreadId("remote:env-1:notanumber:thread-1")).toBeNull();
  });
});
