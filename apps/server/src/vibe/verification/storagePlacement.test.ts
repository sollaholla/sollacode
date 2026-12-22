// @effect-diagnostics nodeBuiltinImport:off - Exercises run placement and sweeps on temp directories.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, it } from "vite-plus/test";

import { sweepRunsDirectoryEntries } from "./orphanSweep.ts";
import {
  buildReapScript,
  parseReapOutput,
  reapProcessesReferencing,
  reapableRoot,
} from "./reap.ts";
import {
  preferredRunsDirectory,
  repoVolumeRunsDirectory,
  worktreesFolderRunsDirectory,
  resolveVerificationRunsDirectory,
  sameVolume,
  type RunsPlacementProbe,
} from "./runsDirectory.ts";
import { RUN_SLOT_COUNT, runDirectoryCandidates, runSlotScope } from "./sandbox.ts";

describe("repository-volume run placement", () => {
  const defaultDir = "C:\\Users\\me\\.solla-code\\vr";

  it("derives a .solla-worktrees sibling scoped to this server", () => {
    const derived = repoVolumeRunsDirectory("D:\\BigGame", defaultDir, true);
    NodeAssert.ok(derived !== null);
    NodeAssert.match(derived, /^D:\\\.solla-worktrees\\vr-[0-9a-f]{6}$/u);
    // The scope follows the server's default runs directory, drive-case blind.
    NodeAssert.equal(
      derived,
      repoVolumeRunsDirectory("D:\\BigGame", "c:\\users\\me\\.solla-code\\vr", true),
    );
    NodeAssert.notEqual(
      derived,
      repoVolumeRunsDirectory("D:\\BigGame", "C:\\other\\.t3\\vr", true),
    );
    NodeAssert.equal(
      repoVolumeRunsDirectory(
        "/mnt/data/repo",
        "/home/me/.t3/userdata/vibe-verification/runs",
        false,
      ),
      `/mnt/data/.solla-worktrees/vr-${(repoVolumeRunsDirectory("/mnt/data/repo", "/home/me/.t3/userdata/vibe-verification/runs", false) ?? "").slice(-6)}`,
    );
  });

  it("refuses roots that have no usable sibling", () => {
    NodeAssert.equal(repoVolumeRunsDirectory("D:\\", defaultDir, true), null);
    NodeAssert.match(
      worktreesFolderRunsDirectory("E:\\Trees", defaultDir, true),
      /^E:\\Trees\\vr-[0-9a-f]{6}$/u,
    );
    NodeAssert.equal(repoVolumeRunsDirectory("\\\\server\\share\\repo", defaultDir, true), null);
    NodeAssert.equal(repoVolumeRunsDirectory("relative\\repo", defaultDir, true), null);
    NodeAssert.equal(repoVolumeRunsDirectory("/", "/home/me/.t3/runs", false), null);
  });

  it("compares Windows volumes by drive letter", () => {
    NodeAssert.equal(sameVolume("D:\\BigGame", "d:\\other", true), true);
    NodeAssert.equal(sameVolume("D:\\BigGame", "C:\\Users\\me", true), false);
    NodeAssert.equal(sameVolume("\\\\server\\share", "C:\\Users\\me", true), null);
  });

  it("prefers the repository's volume only when it is different and has more room", () => {
    const repo = "D:\\BigGame";
    const probeOf = (input: {
      readonly same: boolean | null;
      readonly repoFree: number | null;
      readonly defaultFree: number | null;
    }): RunsPlacementProbe => ({
      sameVolume: () => input.same,
      freeBytes: (target) =>
        target.toLowerCase().startsWith("d:") ? input.repoFree : input.defaultFree,
    });
    const GiB = 1024 ** 3;
    const pick = (probe: RunsPlacementProbe) =>
      preferredRunsDirectory(repo, defaultDir, { windows: true, probe });

    NodeAssert.match(
      pick(probeOf({ same: false, repoFree: 107 * GiB, defaultFree: 20 * GiB })),
      /^D:\\\.solla-worktrees\\vr-[0-9a-f]{6}$/u,
    );
    NodeAssert.equal(
      pick(probeOf({ same: true, repoFree: 107 * GiB, defaultFree: 20 * GiB })),
      defaultDir,
    );
    NodeAssert.equal(
      pick(probeOf({ same: false, repoFree: 20 * GiB, defaultFree: 107 * GiB })),
      defaultDir,
    );
    NodeAssert.equal(
      pick(probeOf({ same: false, repoFree: null, defaultFree: 20 * GiB })),
      defaultDir,
    );
    NodeAssert.equal(
      pick(probeOf({ same: null, repoFree: 107 * GiB, defaultFree: 20 * GiB })),
      defaultDir,
    );
    // An unknown default still yields to a measured repository volume.
    NodeAssert.match(
      pick(probeOf({ same: false, repoFree: 107 * GiB, defaultFree: null })),
      /^D:\\/u,
    );
  });

  it("keeps the legacy default directories", () => {
    NodeAssert.equal(
      resolveVerificationRunsDirectory("/home/me/.t3/userdata", "/home/me/.t3", false),
      "/home/me/.t3/userdata/vibe-verification/runs",
    );
    NodeAssert.equal(
      resolveVerificationRunsDirectory(
        "C:\\Users\\me\\.solla-code\\userdata",
        "C:\\Users\\me\\.solla-code",
        true,
      ),
      "C:\\Users\\me\\.solla-code\\vr",
    );
  });
});

describe("run slots", () => {
  it("reuses fixed per-repository slot names before receipt-derived ones", () => {
    const receiptId = "48bb8332419e502fbd2f23321b997ac0";
    const scope = runSlotScope("D:\\BigGame", true);
    NodeAssert.match(scope, /^[0-9a-f]{6}$/u);
    NodeAssert.equal(scope, runSlotScope("d:/biggame", true));
    NodeAssert.notEqual(runSlotScope("/a", false), runSlotScope("/b", false));

    const windows = runDirectoryCandidates(receiptId, true, scope);
    NodeAssert.deepEqual(windows.slice(0, RUN_SLOT_COUNT), [
      `${scope}-0`,
      `${scope}-1`,
      `${scope}-2`,
      `${scope}-3`,
      `${scope}-4`,
      `${scope}-5`,
      `${scope}-6`,
      `${scope}-7`,
    ]);
    NodeAssert.deepEqual(windows.slice(RUN_SLOT_COUNT), ["48bb8332", "48bb8332419e", receiptId]);
    for (const name of windows)
      NodeAssert.ok(name.length <= 8 || name === receiptId || name.length === 12);

    NodeAssert.deepEqual(runDirectoryCandidates(receiptId, false, scope).at(-1), receiptId);
    // A malformed scope never produces slot names.
    NodeAssert.deepEqual(runDirectoryCandidates(receiptId, false, "NOPE"), [receiptId]);
  });
});

describe("leftover process reaping", () => {
  it("parses only explicit reaped lines", () => {
    NodeAssert.deepEqual(parseReapOutput("reaped 123\r\nnoise\nreaped 7\n reaped 9x\n"), [123, 7]);
    NodeAssert.deepEqual(parseReapOutput(""), []);
  });

  it("accepts only deep absolute Windows paths as match keys", () => {
    NodeAssert.equal(reapableRoot("C:\\Users\\me\\.solla-code\\vr\\a1b2c3-0"), true);
    NodeAssert.equal(reapableRoot("D:\\.solla-worktrees\\vr-a1b2c3\\a1b2c3-0"), true);
    NodeAssert.equal(reapableRoot("C:\\"), false);
    NodeAssert.equal(reapableRoot("C:\\Users"), false);
    NodeAssert.equal(reapableRoot("vr\\a1b2c3-0"), false);
    NodeAssert.equal(reapableRoot("/tmp/vr/slot"), false);
    NodeAssert.equal(reapableRoot("C:\\x\\y\nz\\deep\\path"), false);
  });

  it("passes roots through the environment, never spliced into the script", () => {
    const script = buildReapScript();
    NodeAssert.ok(script.includes("SOLLA_VERIFY_REAP_ROOTS"));
    NodeAssert.ok(!script.includes("C:\\"));
  });

  it("is a no-op off Windows", async () => {
    NodeAssert.deepEqual(
      await reapProcessesReferencing(["C:\\Users\\me\\.solla-code\\vr\\a1b2c3-0"], {
        windows: false,
      }),
      [],
    );
  });
});

describe("orphaned run folder sweep", () => {
  it("removes abandoned entries while leaving active runs and plain files", async () => {
    const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-vr-sweep-"));
    try {
      const stale = NodePath.join(scratch, "a1b2c3-0");
      const discarded = NodePath.join(scratch, ".discarded-deadbeef");
      const active = NodePath.join(scratch, "a1b2c3-1");
      NodeFS.mkdirSync(NodePath.join(stale, "w"), { recursive: true });
      NodeFS.mkdirSync(discarded, { recursive: true });
      NodeFS.mkdirSync(active, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(scratch, "receipts.txt"), "keep\n");

      const outcome = await sweepRunsDirectoryEntries(scratch, {
        active: new Set([active]),
        windows: false,
      });
      NodeAssert.deepEqual(outcome.removed.toSorted(), [discarded, stale].toSorted());
      NodeAssert.deepEqual(outcome.failed, []);
      NodeAssert.equal(NodeFS.existsSync(stale), false);
      NodeAssert.equal(NodeFS.existsSync(discarded), false);
      NodeAssert.equal(NodeFS.existsSync(active), true);
      NodeAssert.equal(NodeFS.existsSync(NodePath.join(scratch, "receipts.txt")), true);
    } finally {
      NodeFS.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("reports nothing for a missing runs directory", async () => {
    const outcome = await sweepRunsDirectoryEntries(
      NodePath.join(NodeOS.tmpdir(), "solla-vr-sweep-missing", "nope"),
      { windows: false },
    );
    NodeAssert.deepEqual(outcome, { removed: [], failed: [], reapedPids: [] });
  });
});
