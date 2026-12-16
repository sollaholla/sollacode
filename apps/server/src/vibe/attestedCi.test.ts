import * as NodeCrypto from "node:crypto";
import { VibeReviewEvidence, VibeReviewId, VibeReviewSubmission } from "@t3tools/contracts";
import { Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { REVIEWER_POLICY } from "./reviewerPolicy.ts";
import { DEFAULT_MCP_CAPABILITIES } from "../mcp/McpSessionRegistry.ts";
import { mcpToolsForThreadScope } from "../mcp/McpToolCatalog.ts";
import { ThreadId } from "@t3tools/contracts";
import * as ci from "./attestedCi.ts";
import {
  attachCi,
  evidencePrompt,
  inspectCi,
  reviewBlockers,
  releaseBlockers,
  reviewRevision,
} from "./reviewEvidence.ts";

const decodeStored = Schema.decodeUnknownSync(Schema.fromJsonString(VibeReviewEvidence));
const decodeInput = Schema.decodeUnknownSync(VibeReviewSubmission);
const item = {
  projectId: "studio",
  title: "Runtime",
  description: "## Acceptance\n- Smoke suite passes",
};
const round = {
  reviewId: VibeReviewId.make("round"),
  reviewedCommit: "a".repeat(40),
  workspaceFingerprint: "snapshot",
  targetGrade: "A+" as const,
  grades: [{ discipline: "Runtime", grade: "A+" as const, findings: "" }],
};
const revision = reviewRevision(item, round);
const now = Date.parse("2026-12-13T12:00:00.000Z");
const keys = NodeCrypto.generateKeyPairSync("ed25519");
const publicKey = keys.publicKey
  .export({ type: "spki", format: "der" })
  .subarray(-32)
  .toString("base64");
const config = { enabled: true, project: item.projectId, attester: "lab", publicKey };
const payload = {
  attester: "lab",
  project: item.projectId,
  revision,
  commit: round.reviewedCommit,
  criterion: "C1",
  suite: "smoke",
  host: "gpu-1",
  tools: [{ name: "Unity", version: "6000.1" }],
  started: "2026-12-13T11:00:00.000Z",
  ended: "2026-12-13T11:10:00.000Z",
  exit: 0,
  passed: 6,
  failed: 0,
  skipped: 0,
  artifacts: [{ name: "results.xml", sha256: "b".repeat(64) }],
};
function signed(fields: Record<string, unknown> = {}, signer = keys.privateKey) {
  const data = { ...payload, ...fields };
  return {
    payload: data,
    signature: NodeCrypto.sign(
      null,
      Buffer.from("solla-vibe-ci-v1\n" + JSON.stringify(data)),
      signer,
    ).toString("base64"),
  };
}
const receipt = signed();
const sha = (text: string) => NodeCrypto.hash("sha256", text);
const check = {
  criterion: "C1",
  source: "attested-ci" as const,
  kind: "execution" as const,
  status: "passed" as const,
  steps: "Smoke suite",
  result: "6 passed",
  artifact: sha(JSON.stringify(receipt)),
};
const submission = { revision, checks: [check] };
// Model the system directory in memory. Never read or create a real trust file.
let bundleRevision = revision;
let trust: string | null;
let bundle: string;
let linked = false;
let platform: NodeJS.Platform;
let fileChecks = 0;
vi.mock("@t3tools/shared/hostProcess", () => ({
  HostProcessPlatform: { defaultValue: () => platform },
}));
let redirected = false;
let invalidUtf8 = false;
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const file = { isFile: () => true, nlink: 1, uid: 0, mode: 0o644, dev: 1, ino: 1 };
  const bytes = (fd: number) =>
    fd === 2 && invalidUtf8 ? Buffer.from([0xff]) : Buffer.from(fd === 1 ? (trust ?? "") : bundle);
  return {
    ...fs,
    lstatSync: (path: string) => {
      fileChecks++;
      return path.endsWith(".json")
        ? { ...file, isFile: () => !linked }
        : { isDirectory: () => true, uid: 0, mode: 0o755 };
    },
    openSync: (path: string) => {
      const prefix = sha(item.projectId);
      if (path === `/etc/solla-vibe-ci/${prefix}.json` && trust !== null) return 1;
      if (path === `/etc/solla-vibe-ci/${prefix}-${bundleRevision}.json`) return 2;
      throw new Error("missing");
    },
    fstatSync: (fd: number) => ({ ...file, ino: redirected ? 2 : 1, size: bytes(fd).length }),
    readSync: (fd: number, dest: Buffer, offset: number, length: number) =>
      bytes(fd).copy(dest, offset, offset, offset + Math.min(128, length)),
    closeSync: () => undefined,
  };
});
const original = ci.readCi;
function blockers() {
  const evidence = attachCi(item, round, submission);
  return reviewBlockers(item, { ...round, evidence }).join(" ");
}

describe("attested CI", () => {
  beforeEach(() => {
    bundleRevision = revision;
    trust = JSON.stringify(config);
    bundle = JSON.stringify([receipt]);
    platform = "linux";
    fileChecks = 0;
    linked = false;
    redirected = false;
    invalidUtf8 = false;
    vi.spyOn(ci, "readCi").mockImplementation((context) => original(context, now));
  });
  afterEach(() => vi.restoreAllMocks());
  it.each(["win32", "darwin"] as const)("refuses %s before file access", (os) => {
    platform = os;
    expect(blockers()).toContain("unsupported: attested CI requires a Linux server");
    expect(fileChecks).toBe(0);
  });
  it("explains the restricted CI exception on every review", () => {
    const prompt = evidencePrompt(item, round);
    expect(prompt).toContain(REVIEWER_POLICY);
    expect(prompt).not.toContain("IDs below, source reviewer");
    const reviewerToolNames = mcpToolsForThreadScope({
      threadId: ThreadId.make("vibe-review:item-1:1"),
      capabilities: new Set([...DEFAULT_MCP_CAPABILITIES, "vibe"]),
    }).map((tool) => tool.name);
    expect(reviewerToolNames).toContain("vibe_ci_receipts");
    expect(prompt).toMatch(/vibe_ci_receipts.*attested-ci.*digest as artifact/);
    expect(prompt).toContain("Visual and graphics verification");
    expect(prompt).toContain("unavailable verification");
  });
  it("bounds nesting before parsing even with quoted delimiters", () => {
    let value = "0";
    for (let i = 0; i < 8; i++) value = `{"a":"]","b":${value},"c":"["}`;
    bundle = "[" + value + "]";
    const parse = vi.spyOn(JSON, "parse");
    expect(blockers()).toContain("malformed");
    expect(parse).not.toHaveBeenCalledWith(bundle);
  });
  it("rejects linked files, swapped descriptors and invalid UTF-8", () => {
    linked = true;
    expect(blockers()).toContain("unsupported");
    linked = false;
    redirected = true;
    expect(blockers()).toContain("unsupported");
    redirected = false;
    invalidUtf8 = true;
    expect(blockers()).toContain("UTF-8");
  });
  it("lists and inspects signed evidence and revalidates persisted provenance at release", () => {
    const report = inspectCi(item, round);
    expect(ci.describeCi(report)).toContain(check.artifact);
    expect(ci.describeCi(report, "C1")).toContain(receipt.signature);
    expect(ci.describeCi(report, "C2")).toContain("No verified");
    const bound = attachCi(item, round, submission);
    const evidence = decodeStored(JSON.stringify(bound));
    expect(evidence.attestations?.[0]?.envelope).toBe(JSON.stringify(receipt));
    const review = { ...round, evidence, status: "passed" as const };
    expect(reviewBlockers(item, review)).toEqual([]);
    expect(releaseBlockers(item, review)).toEqual([]);
    bundle = JSON.stringify([signed({ host: "gpu-2" })]);
    expect(releaseBlockers(item, review).join()).toContain("digest mismatch");
    trust = null;
    expect(releaseBlockers(item, review).join()).toContain("unsupported");
  });
  it.each([
    "[execution] Update the README and verify a saved draft survives a power cycle",
    "[runtime] Verify a saved draft survives a power cycle and update the README",
  ])("requires execution at submission and release for %s", (criterion) => {
    const brief = { ...item, title: "Setup", description: "## Acceptance\n- " + criterion };
    bundleRevision = reviewRevision(brief, round);
    const envelope = signed({ revision: bundleRevision, suite: "draft-recovery" });
    bundle = JSON.stringify([envelope]);
    const execution = {
      ...check,
      steps: "Draft recovery suite",
      artifact: sha(JSON.stringify(envelope)),
    };
    const evidence = attachCi(brief, round, { revision: bundleRevision, checks: [execution] });
    const review = { ...round, status: "passed" as const, evidence };
    const report = {
      criterion: "C1",
      source: "reviewer" as const,
      status: "passed" as const,
      steps: "Compared blob IDs against the supplied results",
      result: "Metadata matches the reviewed diff",
      artifact: "reports/draft.log",
    };
    for (const validate of [reviewBlockers, releaseBlockers]) {
      expect(validate(brief, review)).toEqual([]);
      expect(
        validate(brief, {
          ...review,
          evidence: {
            revision: bundleRevision,
            checks: [{ ...report, kind: "execution" as const }],
          },
        }),
      ).toEqual([]);
      for (const claim of [report, { ...report, kind: "inspection" as const }]) {
        expect(
          validate(brief, {
            ...review,
            evidence: { revision: bundleRevision, checks: [claim] },
          }).join(),
        ).toContain("C1 requires independent execution proof");
      }
    }
  });
  it.each(["C1", "C2"])(
    "requires execution only for explicitly marked [execution] criterion at %s alongside inspection criteria",
    (runtime) => {
      const lines = [
        "[execution] Verify a saved draft survives a power cycle",
        "Update the README",
      ];
      const brief = {
        ...item,
        title: "Docs only: Glossary",
        description:
          "## Acceptance\n- " + (runtime === "C1" ? lines : lines.toReversed()).join("\n- "),
      };
      bundleRevision = reviewRevision(brief, round);
      const envelope = signed({
        revision: bundleRevision,
        criterion: runtime,
        suite: "draft-recovery",
      });
      bundle = JSON.stringify([envelope]);
      const doc = {
        criterion: runtime === "C1" ? "C2" : "C1",
        kind: "inspection" as const,
        source: "reviewer" as const,
        status: "passed" as const,
        steps: "Read the README diff",
        result: "Glossary updated",
        artifact: "README.md",
      };
      const execution = {
        ...check,
        criterion: runtime,
        steps: "Draft recovery suite",
        artifact: sha(JSON.stringify(envelope)),
      };
      for (const validate of [reviewBlockers, releaseBlockers]) {
        for (const reverse of [false, true]) {
          const checks = reverse ? [execution, doc] : [doc, execution];
          const evidence = attachCi(brief, round, { revision: bundleRevision, checks });
          const review = { ...round, status: "passed" as const, evidence };
          expect(validate(brief, review)).toEqual([]);
          const report = {
            criterion: runtime,
            source: "reviewer" as const,
            status: "passed" as const,
            steps: "Compare blob IDs with supplied results",
            result: "All identifiers match",
            artifact: "draft.log",
          };
          for (const claim of [report, { ...report, kind: "inspection" as const }]) {
            const issues = validate(brief, {
              ...review,
              evidence: {
                revision: bundleRevision,
                checks: reverse ? [claim, doc] : [doc, claim],
              },
            });
            expect(issues).toHaveLength(1);
            expect(issues[0]).toContain(runtime + " requires independent execution proof");
          }
        }
      }
    },
  );
  it("requires execution kind when citing attested-ci even with a genuine signed receipt", () => {
    const evidence = attachCi(item, round, submission);
    const { kind: _kind, ...legacy } = check;
    for (const validate of [reviewBlockers, releaseBlockers]) {
      for (const reported of [legacy, { ...check, kind: "inspection" as const }]) {
        const issues = validate(item, {
          ...round,
          status: "passed",
          evidence: { ...evidence, checks: [reported] },
        });
        expect(issues.join()).toContain("execution");
      }
    }
  });
  it("strips supplied envelopes and never treats checkout paths as receipts", () => {
    const forged = attachCi(item, round, submission);
    expect(decodeInput(forged)).toEqual(submission);
    expect(reviewBlockers(item, { ...round, evidence: submission }).join()).toContain("provenance");
    const paths = { revision, checks: [{ ...check, artifact: "./results.xml" }] };
    expect(reviewBlockers(item, { ...round, evidence: paths }).join()).toContain("digest mismatch");
    for (const setting of [
      null,
      "{}",
      JSON.stringify({ ...config, enabled: false }),
      JSON.stringify({ ...config, project: "other" }),
      JSON.stringify({ ...config, publicKey: "?" }),
    ]) {
      trust = setting;
      expect(attachCi(item, round, forged)).toEqual(submission);
      expect(blockers()).toContain("unsupported");
    }
  });
  it.each([
    [{ attester: "unknown" }, "unknown CI attester"],
    [{ project: "other" }, "wrong CI project"],
    [{ commit: "f".repeat(40) }, "different CI commit"],
    [{ revision: "0".repeat(24) }, "stale CI review"],
    [{ criterion: "C2" }, "missing CI receipt"],
    [{ commit: "abc" }, "malformed"],
    [{ exit: 2 }, "CI exit 2"],
    [{ failed: 1 }, "tests failed"],
    [{ skipped: 1 }, "tests skipped"],
    [{ passed: 0 }, "no CI tests"],
    [
      { started: "2026-12-11T11:00:00.000Z", ended: "2026-12-11T11:01:00.000Z" },
      "stale CI receipt",
    ],
    [{ started: "2026-12-13T11:50:00.000Z" }, "time range"],
    [{ ended: "2026-12-14T11:10:00.000Z" }, "time range"],
    [{ tools: [] }, "malformed"],
    [{ artifacts: [] }, "malformed"],
    [{ host: null }, "malformed"],
    [{ tools: [...payload.tools, ...payload.tools] }, "duplicate"],
    [{ artifacts: [...payload.artifacts, ...payload.artifacts] }, "duplicate"],
    [{ extra: true }, "malformed"],
    [{ failed: -1 }, "malformed"],
    [{ passed: 1.5 }, "malformed"],
  ] as const)("blocks %j with %s", (fields, reason) => {
    bundle = JSON.stringify([signed(fields)]);
    expect(blockers()).toContain(reason);
  });
  it("refuses a valid signature from an unenrolled key even when it claims the configured name", () => {
    const other = NodeCrypto.generateKeyPairSync("ed25519");
    const external = signed({ attester: "outside" }, other.privateKey);
    expect(
      NodeCrypto.verify(
        null,
        Buffer.from("solla-vibe-ci-v1\n" + JSON.stringify(external.payload)),
        other.publicKey,
        Buffer.from(external.signature, "base64"),
      ),
    ).toBe(true);
    bundle = JSON.stringify([external]);
    expect(blockers()).toContain("unknown CI attester");
    bundle = JSON.stringify([signed({}, other.privateKey)]);
    expect(blockers()).toContain("invalid CI signature");
  });
  it("rejects bad signatures and altered artifact hashes", () => {
    bundle = JSON.stringify([{ ...receipt, signature: Buffer.alloc(64).toString("base64") }]);
    expect(blockers()).toContain("invalid CI signature");
    bundle = JSON.stringify([receipt]).replace("b".repeat(64), "c".repeat(64));
    expect(blockers()).toContain("tampered");
  });
  it("bounds and rejects ambiguous wire input", () => {
    bundle = JSON.stringify([receipt, receipt]);
    expect(blockers()).toContain("duplicate");
    for (const raw of [
      "[null]",
      "[".repeat(10000),
      "\ufeff" + bundle,
      bundle.replace('"exit":0', '"exit":1,"exit":0'),
      JSON.stringify([{ ...receipt, signature: "bad!" }]),
    ]) {
      bundle = raw;
      expect(blockers()).toContain("malformed");
    }
    bundle = JSON.stringify(["x".repeat(8193)]);
    expect(blockers()).toContain("oversized CI receipt");
    bundle = "x".repeat(49153);
    expect(blockers()).toContain("oversized CI receipt bundle");
  });
});
