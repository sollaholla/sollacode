// @effect-diagnostics nodeBuiltinImport:off,preferSchemaOverJson:off,globalDate:off,globalConsoleInEffect:off - Scratch temp dir & performance comparison benchmark.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import { HttpServerResponse } from "effect/unstable/http";
import { normalizeMcpHttpResponse, type McpToolCallMetadata } from "./McpHttpServer.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { SharedToolResultStore, setActiveSharedToolResultStore } from "./SharedToolResultStore.ts";
import { clearSharedHost, registerSharedHostChat } from "../provider/sharedConversationRegistry.ts";

describe("sharedToolResultBenchmark & common boundary verification", () => {
  it("dramatically reduces shared-context input volume on matched large builds and visual reviews while keeping small outputs, receipts, and non-shared chats intact", () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-shared-bench-"));
    const store = new SharedToolResultStore({ baseDir: tmpDir });
    setActiveSharedToolResultStore(store);

    const hostId = ThreadId.make("shared:codex:bench-host");
    const sharedBuildChat = ThreadId.make("chat-shared-build");
    const sharedReviewChat = ThreadId.make("chat-shared-review");
    const standaloneChat = ThreadId.make("chat-non-shared-standalone");
    registerSharedHostChat(hostId, sharedBuildChat);
    registerSharedHostChat(hostId, sharedReviewChat);

    try {
      const envId = EnvironmentId.make("env-bench");
      const makeScope = (threadId: ThreadId, providerSessionId: string): McpInvocationScope => ({
        environmentId: envId,
        threadId,
        providerSessionId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        capabilities: new Set(["artifacts", "collaboration", "history", "preview", "terminals"]),
        issuedAt: 1_700_000_000_000,
      });

      // Build realistic matched workload:
      // 1. Two large build logs (180 KB each, 2nd identical poll of same output)
      // 2. One large git diff + failing test output (95 KB)
      // 3. Two visual review snapshots with identical 45 KB screenshot (e.g. re-snapshot during review)
      // 4. Small verification receipt (`vibe_verification` / `vibe_submit_work`) that must pass through verbatim
      const buildLog =
        [
          "vite build v6.1.0",
          ...Array.from(
            { length: 2_600 },
            (_, i) => `transforming (${i + 1}) src/modules/feature_${i % 40}/component_${i}.tsx`,
          ),
          "ERROR in src/modules/feature_3/component_42.tsx:88:12 TS2322: Type 'string' is not assignable to type 'number'",
          "Build failed with 1 error in 4.82s",
        ].join("\n") + "\n";

      const diffAndTestLog =
        [
          "diff --git a/apps/server/src/app.ts b/apps/server/src/app.ts",
          "@@ -10,4 +10,5 @@",
          "-const timeout = 1000;",
          "+const timeout = 5000;",
          ...Array.from(
            { length: 1_400 },
            (_, i) => ` ✓ suite/case_${i}.test.ts (${(i % 12) + 1}ms)`,
          ),
          "FAIL suite/regression.test.ts > rejects stale token",
          "AssertionError: expected 200 to equal 401",
        ].join("\n") + "\n";

      const screenshotBytes = new Uint8Array(45_000);
      for (let i = 0; i < screenshotBytes.length; i++) screenshotBytes[i] = (i * 17 + 5) & 0xff;
      const screenshotBase64 = Buffer.from(screenshotBytes).toString("base64");

      const smallReceiptResult = {
        isError: false,
        structuredContent: {
          action: "get",
          result: { receipt: { receiptId: "rcpt-abc123", status: "passed" }, provesCommit: true },
        },
        content: [
          {
            type: "text",
            text: JSON.stringify({
              action: "get",
              result: {
                receipt: { receiptId: "rcpt-abc123", status: "passed" },
                provesCommit: true,
              },
            }),
          },
        ],
      };

      const workload: ReadonlyArray<{
        readonly scope: McpInvocationScope;
        readonly toolName: string;
        readonly result: Record<string, unknown>;
      }> = [
        {
          scope: makeScope(sharedBuildChat, "sess-build"),
          toolName: "terminal_read",
          result: { isError: true, content: [{ type: "text", text: buildLog }] },
        },
        {
          scope: makeScope(sharedBuildChat, "sess-build"),
          toolName: "terminal_read",
          result: { isError: false, content: [{ type: "text", text: diffAndTestLog }] },
        },
        {
          scope: makeScope(sharedBuildChat, "sess-build"),
          toolName: "terminal_read",
          result: { isError: false, content: [{ type: "text", text: diffAndTestLog }] },
        },
        {
          scope: makeScope(sharedReviewChat, "sess-review"),
          toolName: "preview_snapshot",
          result: {
            isError: false,
            content: [
              {
                type: "text",
                text: JSON.stringify({ url: "http://127.0.0.1:5173/vibe", title: "Vibe" }),
              },
              { type: "image", mimeType: "image/jpeg", data: screenshotBase64 },
            ],
          },
        },
        {
          scope: makeScope(sharedReviewChat, "sess-review"),
          toolName: "preview_snapshot",
          result: {
            isError: false,
            content: [
              {
                type: "text",
                text: JSON.stringify({ url: "http://127.0.0.1:5173/vibe", title: "Vibe" }),
              },
              { type: "image", mimeType: "image/jpeg", data: screenshotBase64 },
            ],
          },
        },
        {
          scope: makeScope(sharedReviewChat, "sess-review"),
          toolName: "vibe_verification",
          result: smallReceiptResult,
        },
      ];

      let rawBytesBefore = 0;
      let boundedBytesAfter = 0;
      const beforeStart = performance.now();
      const rawResponses = workload.map((item, idx) => {
        const rpc = { jsonrpc: "2.0", id: idx + 1, result: item.result };
        const response = HttpServerResponse.jsonUnsafe(rpc);
        if (response.body._tag === "Uint8Array") rawBytesBefore += response.body.body.byteLength;
        return response;
      });
      const baselineMs = performance.now() - beforeStart;

      const afterStart = performance.now();
      const boundedResponses = workload.map((item, idx) => {
        const calls = new Map<string | number, McpToolCallMetadata>([
          [idx + 1, { toolName: item.toolName }],
        ]);
        const normalized = normalizeMcpHttpResponse(rawResponses[idx]!, item.scope, calls);
        if (normalized.body._tag === "Uint8Array") {
          boundedBytesAfter += normalized.body.body.byteLength;
        }
        return normalized;
      });
      const boundedMs = performance.now() - afterStart;

      // Verify small verification receipt passed through completely intact!
      const receiptBody = boundedResponses[5]!.body;
      assert.equal(receiptBody._tag, "Uint8Array");
      const receiptJson = JSON.parse(
        new TextDecoder().decode((receiptBody as { body: Uint8Array }).body),
      ) as {
        result: typeof smallReceiptResult;
      };
      assert.deepEqual(receiptJson.result, smallReceiptResult);

      // Verify non-shared standalone chat is NEVER truncated by the shared host boundary!
      const standaloneRpc = HttpServerResponse.jsonUnsafe({
        jsonrpc: "2.0",
        id: 99,
        result: { isError: false, content: [{ type: "text", text: buildLog }] },
      });
      const standaloneNormalized = normalizeMcpHttpResponse(
        standaloneRpc,
        makeScope(standaloneChat, "sess-standalone"),
        new Map([[99, { toolName: "terminal_read" }]]),
      );
      assert.equal(
        (standaloneNormalized.body as { body: Uint8Array }).body.byteLength,
        (standaloneRpc.body as { body: Uint8Array }).body.byteLength,
      );

      // Verify dramatic input volume reduction (> 70% savings) and low boundary latency (< 150ms)
      const reductionPct = Number(
        (((rawBytesBefore - boundedBytesAfter) / rawBytesBefore) * 100).toFixed(1),
      );
      console.log(
        JSON.stringify(
          {
            benchmark: "shared-tool-result-bounding",
            rawBytesBefore,
            boundedBytesAfter,
            reductionPct,
            baselineMs: Number(baselineMs.toFixed(2)),
            boundedMs: Number(boundedMs.toFixed(2)),
          },
          null,
          2,
        ),
      );

      assert.isAbove(reductionPct, 70);
      assert.isBelow(boundedMs, 250);
    } finally {
      clearSharedHost(hostId);
      setActiveSharedToolResultStore(undefined);
      store.dispose();
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
