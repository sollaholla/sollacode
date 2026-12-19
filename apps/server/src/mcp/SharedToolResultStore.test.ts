// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off - Tests verify scratch spill cleanup and exact SHA-256 reconstruction.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import { SharedEvidenceReadError, SharedToolResultStore } from "./SharedToolResultStore.ts";

function makeTempStore(options?: {
  readonly now?: () => number;
  readonly maxMemoryBytes?: number;
  readonly maxDiskBytes?: number;
  readonly boundThresholdBytes?: number;
  readonly ttlMs?: number;
}) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-shared-ev-test-"));
  const store = new SharedToolResultStore({
    baseDir: dir,
    now: options?.now,
    maxMemoryBytes: options?.maxMemoryBytes,
    maxDiskBytes: options?.maxDiskBytes,
    boundThresholdBytes: options?.boundThresholdBytes ?? 2_048,
    ttlMs: options?.ttlMs ?? 60_000,
  });
  return {
    dir,
    store,
    cleanup: () => {
      store.dispose();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("SharedToolResultStore", () => {
  it("pages and reconstructs oversized text losslessly (exact SHA-256) and supports line slicing and search", () => {
    const { store, cleanup } = makeTempStore();
    try {
      const chatA = ThreadId.make("chat-a");
      const envId = EnvironmentId.make("env-1");
      const fullLog = Array.from(
        { length: 400 },
        (_, i) => `line-${String(i + 1).padStart(4, "0")} テスト🚀 payload-chunk-${i}`,
      ).join("\n");
      const expectedSha = NodeCrypto.createHash("sha256").update(fullLog, "utf8").digest("hex");

      const bounded = store.boundMcpToolResult({
        ownerThreadId: chatA,
        providerSessionId: "sess-a",
        environmentId: envId,
        toolName: "terminal_read",
        result: {
          isError: false,
          content: [{ type: "text", text: fullLog }],
        },
      });
      assert.equal(bounded.bounded, true);
      assert.equal(bounded.evidenceIds.length, 1);
      const evidenceId = bounded.evidenceIds[0]!;
      const modelText = (bounded.result.content as Array<{ text: string }>)[0]!.text;
      assert.isBelow(Buffer.byteLength(modelText, "utf8"), Buffer.byteLength(fullLog, "utf8") / 3);
      assert.include(modelText, evidenceId);

      // Reconstruct page-by-page via byte offsets
      let offset = 0;
      const pieces: string[] = [];
      for (let guard = 0; guard < 100; guard++) {
        const page = store.readEvidence({
          evidenceId,
          callerThreadId: chatA,
          mode: "page",
          byteOffset: offset,
          maxBytes: 2_048,
        });
        assert.equal(page.sha256, expectedSha);
        pieces.push(page.content);
        if (!page.hasMore) break;
        offset = page.nextByteOffset;
      }
      const rebuilt = pieces.join("");
      const rebuiltSha = NodeCrypto.createHash("sha256").update(rebuilt, "utf8").digest("hex");
      assert.equal(rebuiltSha, expectedSha);
      assert.equal(rebuilt, fullLog);

      // Exact line slice
      const lineSlice = store.readEvidence({
        evidenceId,
        callerThreadId: chatA,
        mode: "lines",
        startLine: 150,
        endLine: 152,
      });
      assert.include(lineSlice.content, "line-0150");
      assert.include(lineSlice.content, "line-0152");
      assert.notInclude(lineSlice.content, "line-0153");

      // Search
      const searchHit = store.readEvidence({
        evidenceId,
        callerThreadId: chatA,
        mode: "search",
        query: "payload-chunk-299",
      });
      assert.equal(searchHit.matches?.length, 1);
      assert.include(searchHit.content, "line-0300");
    } finally {
      cleanup();
    }
  });

  it("isolates identical outputs across different chats, deduplicates within one chat, and never deduplicates side-effect tools or errors", () => {
    const { store, cleanup } = makeTempStore();
    try {
      const chatA = ThreadId.make("chat-a");
      const chatB = ThreadId.make("chat-b");
      const envId = EnvironmentId.make("env-1");
      const repeatedOutput = "BUILD LOG OUTPUT LINE\n".repeat(400);

      const firstA = store.boundMcpToolResult({
        ownerThreadId: chatA,
        providerSessionId: "sess-a",
        environmentId: envId,
        toolName: "terminal_read",
        result: { isError: false, content: [{ type: "text", text: repeatedOutput }] },
      });
      const secondA = store.boundMcpToolResult({
        ownerThreadId: chatA,
        providerSessionId: "sess-a",
        environmentId: envId,
        toolName: "terminal_read",
        result: { isError: false, content: [{ type: "text", text: repeatedOutput }] },
      });
      // Same chat deduplicates to same evidenceId and shrinks further!
      assert.equal(secondA.evidenceIds[0], firstA.evidenceIds[0]);
      const secondAText = (secondA.result.content as Array<{ text: string }>)[0]!.text;
      assert.include(secondAText, "Deduplicated");

      // Different chat with IDENTICAL output gets its own independent evidenceId!
      const firstB = store.boundMcpToolResult({
        ownerThreadId: chatB,
        providerSessionId: "sess-b",
        environmentId: envId,
        toolName: "terminal_read",
        result: { isError: false, content: [{ type: "text", text: repeatedOutput }] },
      });
      assert.notEqual(firstB.evidenceIds[0], firstA.evidenceIds[0]);

      // Cross-chat retrieval is strictly denied!
      let crossErr: unknown;
      try {
        store.readEvidence({
          evidenceId: firstA.evidenceIds[0]!,
          callerThreadId: chatB,
        });
      } catch (err) {
        crossErr = err;
      }
      assert.instanceOf(crossErr, SharedEvidenceReadError);
      assert.equal((crossErr as SharedEvidenceReadError).code, "cross_chat_forbidden");

      // Side-effect tools (e.g. vibe_submit_work) NEVER collapse distinct submissions
      const sub1 = store.boundMcpToolResult({
        ownerThreadId: chatA,
        providerSessionId: "sess-a",
        environmentId: envId,
        toolName: "vibe_submit_work",
        result: {
          isError: false,
          structuredContent: { status: "recorded", detail: "D".repeat(4_000) },
          content: [
            {
              type: "text",
              text: JSON.stringify({ status: "recorded", detail: "D".repeat(4_000) }),
            },
          ],
        },
      });
      const sub2 = store.boundMcpToolResult({
        ownerThreadId: chatA,
        providerSessionId: "sess-a",
        environmentId: envId,
        toolName: "vibe_submit_work",
        result: {
          isError: false,
          structuredContent: { status: "recorded", detail: "D".repeat(4_000) },
          content: [
            {
              type: "text",
              text: JSON.stringify({ status: "recorded", detail: "D".repeat(4_000) }),
            },
          ],
        },
      });
      assert.notEqual(sub1.evidenceIds[0], sub2.evidenceIds[0]);
      assert.equal((sub1.result.structuredContent as Record<string, unknown>).status, "recorded");
      assert.equal((sub2.result.structuredContent as Record<string, unknown>).status, "recorded");
      assert.notInclude((sub2.result.content as Array<{ text: string }>)[0]!.text, "Deduplicated");

      // Tool failures are never deduplicated either
      const err1 = store.boundMcpToolResult({
        ownerThreadId: chatA,
        providerSessionId: "sess-a",
        environmentId: envId,
        toolName: "terminal_read",
        result: { isError: true, content: [{ type: "text", text: "ERR\n".repeat(1_000) }] },
      });
      const err2 = store.boundMcpToolResult({
        ownerThreadId: chatA,
        providerSessionId: "sess-a",
        environmentId: envId,
        toolName: "terminal_read",
        result: { isError: true, content: [{ type: "text", text: "ERR\n".repeat(1_000) }] },
      });
      assert.notEqual(err1.evidenceIds[0], err2.evidenceIds[0]);
    } finally {
      cleanup();
    }
  });

  it("keeps first visual review image intact, deduplicates repeated identical images with lossless retrieval, and enforces revocation, expiry, reconnect, and bounded memory/disk", () => {
    let nowMs = 1_000;
    const { store, cleanup } = makeTempStore({
      now: () => nowMs,
      maxMemoryBytes: 8_192,
      maxDiskBytes: 32_768,
      ttlMs: 30_000,
    });
    try {
      const chatA = ThreadId.make("chat-visual");
      const envId = EnvironmentId.make("env-1");
      const fakePng = new Uint8Array(6_000);
      for (let i = 0; i < fakePng.length; i++) fakePng[i] = (i * 31) & 0xff;
      const expectedBase64 = Buffer.from(fakePng).toString("base64");

      // First image stays intact inline AND gets an evidence handle.
      const img1 = store.boundMcpToolResult({
        ownerThreadId: chatA,
        providerSessionId: "sess-v1",
        environmentId: envId,
        toolName: "preview_snapshot",
        result: {
          isError: false,
          content: [
            { type: "text", text: '{"url":"http://localhost:5173"}' },
            { type: "image", mimeType: "image/png", data: fakePng },
          ],
        },
      });
      const img1Blocks = img1.result.content as Array<Record<string, unknown>>;
      assert.equal(
        img1Blocks.some((b) => b.type === "image"),
        true,
      );
      const imageEvidenceId = img1.evidenceIds[0]!;

      // Second identical image in same chat is deduplicated to a compact text reference!
      const img2 = store.boundMcpToolResult({
        ownerThreadId: chatA,
        providerSessionId: "sess-v1",
        environmentId: envId,
        toolName: "preview_snapshot",
        result: {
          isError: false,
          content: [{ type: "image", mimeType: "image/png", data: fakePng }],
        },
      });
      const img2Blocks = img2.result.content as Array<Record<string, unknown>>;
      assert.equal(
        img2Blocks.some((b) => b.type === "image"),
        false,
      );
      assert.include(String(img2Blocks[0]!.text), imageEvidenceId);

      // Reconnect (new providerSessionId on same active chat) can still read exact lossless image!
      const retrieved = store.readEvidence({
        evidenceId: imageEvidenceId,
        callerThreadId: chatA,
        callerSessionId: "sess-v2-reconnected",
        mode: "image",
      });
      assert.equal(retrieved.imageBase64, expectedBase64);
      assert.equal(retrieved.mimeType, "image/png");

      // Spill to disk & LRU eviction keeps memory & disk strictly bounded
      for (let i = 0; i < 8; i++) {
        store.boundMcpToolResult({
          ownerThreadId: chatA,
          providerSessionId: "sess-v2-reconnected",
          environmentId: envId,
          toolName: "terminal_read",
          result: {
            isError: false,
            content: [{ type: "text", text: `chunk-${i}-` + "A".repeat(7_000) }],
          },
        });
      }
      const stats = store.stats();
      assert.isAtMost(stats.memoryBytesUsed, 8_192);
      assert.isAtMost(stats.diskBytesUsed, 32_768);

      // Expiry produces honest evidence_expired error
      const fresh = store.boundMcpToolResult({
        ownerThreadId: chatA,
        providerSessionId: "sess-v2-reconnected",
        environmentId: envId,
        toolName: "terminal_read",
        result: { isError: false, content: [{ type: "text", text: "E".repeat(4_000) }] },
      });
      nowMs += 35_000;
      let expErr: unknown;
      try {
        store.readEvidence({ evidenceId: fresh.evidenceIds[0]!, callerThreadId: chatA });
      } catch (err) {
        expErr = err;
      }
      assert.instanceOf(expErr, SharedEvidenceReadError);
      assert.equal((expErr as SharedEvidenceReadError).code, "evidence_expired");

      // Revoked session is denied with access_revoked!
      const revTarget = store.boundMcpToolResult({
        ownerThreadId: chatA,
        providerSessionId: "sess-revoke-me",
        environmentId: envId,
        toolName: "terminal_read",
        result: { isError: false, content: [{ type: "text", text: "R".repeat(4_000) }] },
      });
      store.revokeProviderSession("sess-revoke-me");
      let revErr: unknown;
      try {
        store.readEvidence({
          evidenceId: revTarget.evidenceIds[0]!,
          callerThreadId: chatA,
          callerSessionId: "sess-revoke-me",
        });
      } catch (err) {
        revErr = err;
      }
      assert.instanceOf(revErr, SharedEvidenceReadError);
      assert.equal((revErr as SharedEvidenceReadError).code, "access_revoked");
    } finally {
      cleanup();
    }
  });
});
