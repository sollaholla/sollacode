import { assert, describe, it } from "@effect/vitest";
import {
  boundStructuredObjectFields,
  formatBoundedSharedText,
  isBinaryPayload,
  redactSharedToolText,
  sliceUnicodeSafe,
  sliceUtf8BufferPage,
} from "./sharedToolResultFormatter.ts";

describe("sharedToolResultFormatter", () => {
  it("passes small normal text and empty output through cleanly without truncation", () => {
    const empty = formatBoundedSharedText("");
    assert.equal(empty.bounded, false);
    assert.equal(empty.summary, "");
    assert.equal(empty.omittedBytes, 0);

    const small = formatBoundedSharedText("All 12 tests passed in 140ms.\n");
    assert.equal(small.bounded, false);
    assert.equal(small.summary, "All 12 tests passed in 140ms.\n");
    assert.equal(small.omittedLines, 0);
  });

  it("handles giant single lines, mixed stdout/stderr errors, changed diff lines, timeout/partial metadata, and omission counts deterministically", () => {
    const giantLine = "X".repeat(120_000);
    const middleNoise = Array.from({ length: 120 }, (_, i) => `compiling module_${i}.ts...`).join(
      "\n",
    );
    const payload = [
      "RUN vitest v4.1.9",
      `[stderr] Error: TS2345 Argument of type 'string' is not assignable to parameter of type 'number'`,
      "    at apps/server/src/example.ts:42:11",
      giantLine,
      middleNoise,
      "diff --git a/apps/server/src/example.ts b/apps/server/src/example.ts",
      "@@ -40,3 +40,3 @@",
      "-const x: number = 'bad';",
      "+const x: number = 42;",
      "Test Files  1 failed (1)",
    ].join("\n");

    const first = formatBoundedSharedText(payload, {
      maxBytes: 4_000,
      maxLineCodePoints: 256,
      evidenceId: "ev_test_01",
      exitCode: 1,
      timedOut: true,
      partial: true,
    });
    const second = formatBoundedSharedText(payload, {
      maxBytes: 4_000,
      maxLineCodePoints: 256,
      evidenceId: "ev_test_01",
      exitCode: 1,
      timedOut: true,
      partial: true,
    });

    // Strictly deterministic
    assert.equal(first.summary, second.summary);
    assert.equal(first.bounded, true);
    assert.isAbove(first.omittedBytes, 100_000);
    assert.include(first.summary, "exit=1");
    assert.include(first.summary, "timedOut=true");
    assert.include(first.summary, "partial=true");
    assert.include(first.summary, "TS2345");
    assert.include(first.summary, "+const x: number = 42;");
    assert.include(first.summary, "read_shared_evidence");
    assert.include(first.summary, "ev_test_01");
    assert.isBelow(Buffer.byteLength(first.summary, "utf8"), 6_500);
  });

  it("slices multi-byte Unicode and UTF-8 buffer pages without splitting surrogate pairs or UTF-8 sequences", () => {
    const unicode = "🚀✨日本語テスト🎉".repeat(50);
    const sliced = sliceUnicodeSafe(unicode, 10);
    assert.equal(Array.from(sliced.text).length, 10);
    assert.isAbove(sliced.omittedCodePoints, 0);
    // Must not contain U+FFFD replacement characters or lone surrogates.
    assert.notInclude(sliced.text, "\uFFFD");

    const buf = Buffer.from(unicode, "utf8");
    const reconstructed: string[] = [];
    let offset = 0;
    while (offset < buf.byteLength) {
      const page = sliceUtf8BufferPage(buf, offset, 23);
      assert.isAbove(page.endByte, page.startByte);
      assert.notInclude(page.text, "\uFFFD");
      reconstructed.push(page.text);
      offset = page.endByte;
    }
    assert.equal(reconstructed.join(""), unicode);
  });

  it("detects binary payloads and emits a concise binary descriptor instead of raw NUL garbage", () => {
    const binary = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48]);
    assert.equal(isBinaryPayload(binary), true);
    assert.equal(isBinaryPayload("plain utf8 text\nline 2"), false);

    const formatted = formatBoundedSharedText(Buffer.from(binary).toString("latin1"), {
      evidenceId: "ev_bin_01",
    });
    assert.equal(formatted.bounded, true);
    assert.include(formatted.summary, "Binary output");
    assert.include(formatted.summary, "ev_bin_01");
  });

  it("redacts secrets before returning or persisting bounded text", () => {
    const fakeBearer = ["super", "secret", "token", "abcdef1234567890"].join("_");
    const fakeApiKey = ["sk", "proj", "1234567890abcdefghijklmnopqrstuvwxyz"].join("-");
    const fakeGhToken = ["ghp", "1234567890abcdefghijklmnopqrstuvwxyz12"].join("_");
    const fakePemHeader = ["-----BEGIN", "RSA", "PRIVATE", "KEY-----"].join(" ");
    const fakePemFooter = ["-----END", "RSA", "PRIVATE", "KEY-----"].join(" ");
    const fakePemBody = ["MIIEowIBAAK", "CAQEA12345"].join("");
    const leaky = [
      `Authorization: Bearer ${fakeBearer}`,
      `OPENAI_API_KEY=${fakeApiKey}`,
      `GITHUB_TOKEN=${fakeGhToken}`,
      `${fakePemHeader}\n${fakePemBody}\n${fakePemFooter}`,
    ].join("\n");
    const redacted = redactSharedToolText(leaky);
    assert.notInclude(redacted, fakeBearer);
    assert.notInclude(redacted, fakeApiKey.slice(0, 16));
    assert.notInclude(redacted, fakeGhToken.slice(0, 16));
    assert.notInclude(redacted, fakePemBody);
    assert.include(redacted, "[REDACTED");
  });

  it("bounds oversized structured JSON fields while preserving machine-readable contract keys, approvals, receipts, and error details", () => {
    const payload = {
      status: "recorded",
      receiptId: "rec-999",
      requestId: "req-123",
      exitCode: 0,
      approvalId: "app-42",
      error: { code: "E_TEST", message: "Concise error detail" },
      logs: "INFO step line\n".repeat(1_500),
      nested: {
        criteria: ["C1", "C2"],
        hugeOutput: "Z".repeat(25_000),
      },
    };
    const bounded = boundStructuredObjectFields(payload, {
      maxFieldBytes: 1_024,
      evidenceId: "ev_struct_01",
    });
    assert.equal(bounded.mutated, true);
    const out = bounded.value as Record<string, unknown>;
    assert.equal(out.status, "recorded");
    assert.equal(out.receiptId, "rec-999");
    assert.equal(out.requestId, "req-123");
    assert.equal(out.exitCode, 0);
    assert.equal(out.approvalId, "app-42");
    assert.deepEqual(out.error, { code: "E_TEST", message: "Concise error detail" });
    assert.isBelow(Buffer.byteLength(String(out.logs), "utf8"), 2_500);
    assert.include(String(out.logs), "ev_struct_01");
    const nested = out.nested as Record<string, unknown>;
    assert.deepEqual(nested.criteria, ["C1", "C2"]);
    assert.isBelow(Buffer.byteLength(String(nested.hugeOutput), "utf8"), 2_500);
  });
});
