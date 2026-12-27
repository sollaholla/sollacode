// @effect-diagnostics nodeBuiltinImport:off - Creates temporary host cache and git fixtures.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import { VibeAttention, VibeAttentionResumeStatus } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe } from "vite-plus/test";

import {
  formatVibeLowDiskPauseMessage,
  isLowDiskErrorText,
  sweepSafeHostCaches,
} from "./vibeStorage.ts";
import { runVerification, type RunRequest } from "./verification/runner.ts";
import type { VerificationCommand, VerificationProject } from "./verification/config.ts";
import { hashFile } from "./verification/files.ts";
import { openReceiptStore } from "./verification/receipts.ts";

const GiB = 1024 ** 3;

describe("Vibe low-disk detection, safe host cache sweeping, and stage-preserving recovery", () => {
  it("classifies disk-exhaustion messages across POSIX, SQLite, and Windows error formats", () => {
    assert.isTrue(isLowDiskErrorText("fatal: write failure: No space left on device"));
    assert.isTrue(isLowDiskErrorText("Error: ENOSPC: no space left on device, write"));
    assert.isTrue(isLowDiskErrorText("SQLITE_FULL: database or disk is full"));
    assert.isTrue(isLowDiskErrorText("Win32 error 112: There is not enough space on the disk"));
    assert.isTrue(isLowDiskErrorText("free disk space is below the reserve"));

    assert.isFalse(isLowDiskErrorText("fatal: merge conflict in src/app.ts"));
    assert.isFalse(isLowDiskErrorText("HTTP 429 rate limit exceeded"));
    assert.isFalse(isLowDiskErrorText(""));
  });

  it("formats clear auto-resume low-disk pause messages for every pipeline stage", () => {
    for (const stage of ["builder", "review", "merge", "verification", "deploy"] as const) {
      const message = formatVibeLowDiskPauseMessage(stage, "ENOSPC");
      assert.include(message.toLowerCase(), "disk");
      assert.include(message.toLowerCase(), "resume");
    }
  });

  it("decodes optional resumeStatus on VibeAttention for reviewing, merging, and queued", () => {
    const decodeStatus = Schema.decodeUnknownSync(VibeAttentionResumeStatus);
    assert.equal(decodeStatus("queued"), "queued");
    assert.equal(decodeStatus("reviewing"), "reviewing");
    assert.equal(decodeStatus("merging"), "merging");

    const decodeAttention = Schema.decodeUnknownSync(VibeAttention);
    const parsed = decodeAttention({
      kind: "low-disk",
      message: "Paused while disk space is low.",
      at: "2026-12-18T12:00:00.000Z",
      resumeStatus: "reviewing",
    });
    assert.equal(parsed.resumeStatus, "reviewing");

    // Existing records without resumeStatus continue to decode cleanly.
    const legacy = decodeAttention({
      kind: "low-disk",
      message: "Legacy pause",
      at: "2026-12-18T12:00:00.000Z",
    });
    assert.isUndefined(legacy.resumeStatus);
  });

  it.effect("sweeps only aged, inactive voice downloads and verification run directories", () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-safe-cache-sweep-"));
      try {
        const stateDir = NodePath.join(root, "state");
        const voiceDownloads = NodePath.join(stateDir, "voice-runtime", "downloads");
        const runsDir = NodePath.join(stateDir, "vibe-verification", "runs");
        const extraRunsDir = NodePath.join(root, "custom-runs");
        const liveDb = NodePath.join(stateDir, "state.sqlite");

        NodeFS.mkdirSync(voiceDownloads, { recursive: true });
        NodeFS.mkdirSync(runsDir, { recursive: true });
        NodeFS.mkdirSync(extraRunsDir, { recursive: true });
        NodeFS.writeFileSync(liveDb, "sqlite-live");

        const staleDownload = NodePath.join(voiceDownloads, "old-model.bin");
        const freshDownload = NodePath.join(voiceDownloads, "new-model.bin");
        const staleRun = NodePath.join(runsDir, "run-stale");
        const activeRun = NodePath.join(runsDir, "run-active");
        const freshRun = NodePath.join(runsDir, "run-fresh");
        const extraStaleRun = NodePath.join(extraRunsDir, "run-extra-stale");

        NodeFS.writeFileSync(staleDownload, "stale");
        NodeFS.writeFileSync(freshDownload, "fresh");
        NodeFS.mkdirSync(staleRun);
        NodeFS.mkdirSync(activeRun);
        NodeFS.mkdirSync(freshRun);
        NodeFS.mkdirSync(extraStaleRun);

        const nowMs = 1_766_060_400_000;
        const staleTimeSec = (nowMs - 60 * 60_000) / 1000;
        const freshTimeSec = (nowMs - 1_000) / 1000;
        for (const p of [staleDownload, staleRun, activeRun, extraStaleRun]) {
          NodeFS.utimesSync(p, staleTimeSec, staleTimeSec);
        }
        for (const p of [freshDownload, freshRun]) {
          NodeFS.utimesSync(p, freshTimeSec, freshTimeSec);
        }

        const result = yield* Effect.promise(() =>
          sweepSafeHostCaches({
            stateDir,
            runsDirectories: [extraRunsDir],
            activeRunPaths: new Set([activeRun]),
            minAgeMs: 10 * 60_000,
            nowMs,
          }),
        );

        assert.equal(result.removedVoiceDownloads, 1);
        assert.equal(result.removedVerificationRuns, 2);

        assert.isFalse(NodeFS.existsSync(staleDownload));
        assert.isTrue(NodeFS.existsSync(freshDownload));
        assert.isFalse(NodeFS.existsSync(staleRun));
        assert.isFalse(NodeFS.existsSync(extraStaleRun));
        assert.isTrue(NodeFS.existsSync(activeRun));
        assert.isTrue(NodeFS.existsSync(freshRun));
        assert.isTrue(NodeFS.existsSync(liveDb));
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );

  it.effect("accepts onLowDisk preflight hook on RunRequest and completes host-worktree run", () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-verify-lowdisk-"));
      try {
        const repoDir = NodePath.join(root, "repo");
        const runsDir = NodePath.join(root, "runs");
        const stateDir = NodePath.join(root, "state");
        NodeFS.mkdirSync(repoDir, { recursive: true });
        NodeFS.mkdirSync(runsDir, { recursive: true });
        NodeFS.mkdirSync(stateDir, { recursive: true });

        const gitPath = ["/usr/bin/git", "/opt/homebrew/bin/git"].find((p) => NodeFS.existsSync(p));
        if (!gitPath) return;

        const { execFileSync } = yield* Effect.promise(() => import("node:child_process"));
        execFileSync(gitPath, ["init", "-b", "main"], { cwd: repoDir });
        execFileSync(gitPath, ["config", "user.email", "test@example.com"], { cwd: repoDir });
        execFileSync(gitPath, ["config", "user.name", "Test"], { cwd: repoDir });
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "hello\n");
        execFileSync(gitPath, ["add", "README.md"], { cwd: repoDir });
        execFileSync(gitPath, ["commit", "-m", "init"], { cwd: repoDir });
        const commit = execFileSync(gitPath, ["rev-parse", "HEAD"], {
          cwd: repoDir,
          encoding: "utf8",
        }).trim();

        const gitHash = yield* Effect.promise(() => hashFile(gitPath, 256 * 1024 * 1024));
        assert.isDefined(gitHash);
        if (!gitHash) return;
        const store = openReceiptStore(stateDir);
        assert.isNotNull(store);
        if (!store) return;

        let onLowDiskCalls = 0;
        const command: VerificationCommand = {
          id: "low-disk-probe",
          argv: ["/usr/bin/true"],
          timeoutSeconds: 30,
          resultFiles: [],
        };
        const project: VerificationProject = {
          repositoryRoot: repoDir,
          codex: { path: gitPath, sha256: gitHash },
          git: { path: gitPath, sha256: gitHash },
          commands: [command],
        };

        /** The answer for a 23 GiB checkout beside the reserve the runner asks for. */
        const roomFor =
          (free: () => number): NonNullable<RunRequest["checkRoom"]> =>
          async ({ reserveBytes }) => {
            const neededBytes = reserveBytes + 23 * GiB;
            return free() >= neededBytes
              ? null
              : { kind: "space", message: "Waiting.", neededBytes, freeBytes: free() };
          };
        const request: RunRequest = {
          store,
          receiptId: "a".repeat(32),
          key: "b".repeat(64),
          project,
          command,
          commit,
          runsDirectory: runsDir,
          stateDir,
          baseDir: root,
          now: () => "2026-12-18T12:00:00.000Z",
          executionMode: "host-worktree",
          checkRoom: roomFor(() => 64 * GiB),
          onLowDisk: async () => {
            onLowDiskCalls += 1;
          },
          allowUncontainedHostForTests: true,
        };

        const receipt = yield* Effect.promise(() => runVerification(request));
        assert.equal(receipt.status, "passed");
        assert.equal(onLowDiskCalls, 0);

        // Low-disk preflight invokes onLowDisk once, re-probes headroom, and passes once reclaimed.
        let simulatedFreeBytes = 1024;
        let reclaimCalls = 0;
        const recoveredReceipt = yield* Effect.promise(() =>
          runVerification({
            ...request,
            receiptId: "c".repeat(32),
            checkRoom: roomFor(() => simulatedFreeBytes),
            onLowDisk: async () => {
              reclaimCalls += 1;
              simulatedFreeBytes = 64 * GiB;
            },
          }),
        );
        assert.equal(reclaimCalls, 1);
        assert.equal(recoveredReceipt.status, "passed");

        // When it still does not fit after onLowDisk, fail cleanly without looping.
        let stillLowCalls = 0;
        const blockedReceipt = yield* Effect.promise(() =>
          runVerification({
            ...request,
            receiptId: "d".repeat(32),
            reserveBytes: 10 * GiB,
            checkRoom: roomFor(() => 6 * GiB),
            onLowDisk: async () => {
              stillLowCalls += 1;
            },
          }),
        );
        assert.equal(stillLowCalls, 1);
        assert.equal(blockedReceipt.status, "unsupported");
        assert.isTrue(isLowDiskErrorText(blockedReceipt.reason));
        assert.include(blockedReceipt.reason ?? "", "it needs 33.0 GB free and 6.00 GB is free");

        // Another checkout has the room: said in words, and still recognised as low disk.
        const promisedReceipt = yield* Effect.promise(() =>
          runVerification({
            ...request,
            receiptId: "1".repeat(32),
            checkRoom: async () => ({
              kind: "space",
              message: "",
              neededBytes: 28 * GiB,
              freeBytes: 40 * GiB,
              promisedBytes: 23 * GiB,
            }),
          }),
        );
        assert.equal(promisedReceipt.status, "unsupported");
        assert.isTrue(isLowDiskErrorText(promisedReceipt.reason));
        assert.include(
          promisedReceipt.reason ?? "",
          "it needs 28.0 GB free and 40.0 GB is free, but another checkout that is still being created needs 23.0 GB of it",
        );

        // Nobody said whether it fits: that is not the same as fitting.
        const { checkRoom: _checkRoom, ...unchecked } = request;
        const uncheckedReceipt = yield* Effect.promise(() =>
          runVerification({ ...unchecked, receiptId: "e".repeat(32) }),
        );
        assert.equal(uncheckedReceipt.status, "unsupported");
        assert.include(uncheckedReceipt.reason ?? "", "could not be measured");

        // Cleaning up cannot fix a setting, so the owner's message is passed on at once.
        const callsBefore = onLowDiskCalls;
        const misconfigured = yield* Effect.promise(() =>
          runVerification({
            ...request,
            receiptId: "f".repeat(32),
            checkRoom: async () => ({
              kind: "config",
              message: "Cannot safely estimate checkout size.",
              neededBytes: null,
              freeBytes: 64 * GiB,
            }),
          }),
        );
        assert.equal(misconfigured.status, "unsupported");
        assert.equal(misconfigured.reason, "Cannot safely estimate checkout size.");
        assert.equal(onLowDiskCalls, callsBefore);
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
  );
});
