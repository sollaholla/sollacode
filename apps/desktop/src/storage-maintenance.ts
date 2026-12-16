// @effect-diagnostics nodeBuiltinImport:off - Standalone post-install entry point.
// @effect-diagnostics globalDate:off - Detached Node CLI has no Effect runtime.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  parseKeepReleasesOption,
  type ReleaseCleanupOutcome,
} from "@t3tools/shared/releaseRetentionPolicy";
import {
  cleanupReleaseArtifacts,
  cleanupReleaseRoot,
  findCandidateReleaseRoot,
  type RemovedReleaseArtifact,
} from "./storage/releaseRetention.ts";
import { cleanupReleaseHousekeeping } from "./storage/releaseHousekeeping.ts";
import { storageCleanupEnabled } from "./storage/storageCleanupSettings.ts";
import { openStoragePaths } from "./storage/openStoragePaths.ts";
import { availableStorageBytes } from "./storage/availableStorage.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    artifact: { type: "string" },
    "release-root": { type: "string" },
    settings: { type: "string" },
    "keep-releases": { type: "string" },
  },
});
const artifactPath = values.artifact?.trim() || undefined;
const releaseRoot = values["release-root"]?.trim() || undefined;
if (!artifactPath && !releaseRoot) throw new Error("--artifact or --release-root is required");
const keepReleases = parseKeepReleasesOption(values["keep-releases"]);
const configuredHome = process.env.T3CODE_HOME?.trim() || undefined;
// Only fall back to the default settings path when --settings is omitted; an explicit blank
// --settings value passes "" to storageCleanupEnabled so it fails closed.
const settingsPath =
  values.settings !== undefined
    ? values.settings.trim()
    : NodePath.join(
        configuredHome ?? NodePath.join(NodeOS.homedir(), ".solla-code"),
        "userdata",
        "settings.json",
      );

async function maintainRelease() {
  const storageProbePath = releaseRoot ?? NodePath.dirname(artifactPath!);
  const beforeBytes = await availableStorageBytes(storageProbePath);
  const removed: Array<RemovedReleaseArtifact> = [];
  const onRemoved = (entry: RemovedReleaseArtifact) => {
    removed.push(entry);
  };
  let outcome: ReleaseCleanupOutcome | undefined;
  const onOutcome = (nextOutcome: ReleaseCleanupOutcome) => {
    outcome = nextOutcome;
  };
  let cleanupError: unknown;
  try {
    if (releaseRoot) {
      await cleanupReleaseRoot({
        releaseRoot,
        ...(artifactPath ? { preserveArtifactPath: artifactPath } : {}),
        ...(keepReleases !== undefined ? { keepReleases } : {}),
        nowMs: Date.now(),
        isEnabled: () => storageCleanupEnabled(settingsPath),
        openPaths: openStoragePaths,
        onRemoved,
        onOutcome,
      });
    } else {
      await cleanupReleaseArtifacts({
        artifactPath: artifactPath!,
        ...(keepReleases !== undefined ? { keepReleases } : {}),
        nowMs: Date.now(),
        isEnabled: () => storageCleanupEnabled(settingsPath),
        openPaths: openStoragePaths,
        onRemoved,
        onOutcome,
      });
    }
  } catch (error: unknown) {
    cleanupError = error;
  }

  if (cleanupError === undefined || removed.length > 0) {
    const afterBytes = await availableStorageBytes(storageProbePath).catch(() => beforeBytes);
    const resolvedOutcome: ReleaseCleanupOutcome = outcome ?? {
      status: removed.length > 0 ? "cleaned" : "no_eligible_artifacts",
      canTightenRetention: false,
      nextTighterKeepReleases: null,
    };
    process.stdout.write(
      `${JSON.stringify({
        event: "release storage cleanup",
        status: resolvedOutcome.status,
        canTightenRetention: resolvedOutcome.canTightenRetention,
        nextTighterKeepReleases: resolvedOutcome.nextTighterKeepReleases,
        removed,
        availableBytesDelta: afterBytes - beforeBytes,
      })}\n`,
    );
  }
  await maintainReleaseHousekeeping();
  if (cleanupError !== undefined) {
    throw cleanupError;
  }
}

/**
 * Sweep leaked scratch folders and old deploy logs. Reported on its own line so the
 * `release storage cleanup` line keeps its shape, and never sets the exit status: the low-disk
 * retention tiers read that status for the artifact pass alone.
 */
async function maintainReleaseHousekeeping() {
  const housekeepingRoot =
    releaseRoot ?? findCandidateReleaseRoot(NodePath.resolve(NodePath.dirname(artifactPath!)));
  if (!housekeepingRoot) return;
  try {
    const result = await cleanupReleaseHousekeeping({
      releaseRoot: housekeepingRoot,
      nowMs: Date.now(),
      isEnabled: () => storageCleanupEnabled(settingsPath),
      openPaths: openStoragePaths,
    });
    process.stdout.write(`${JSON.stringify({ event: "release housekeeping", ...result })}\n`);
  } catch (error: unknown) {
    process.stderr.write(`Release housekeeping skipped: ${String(error)}\n`);
  }
}

void maintainRelease().catch((error: unknown) => {
  // Post-install shell callers use `|| true` so cleanup never triggers a rollback, while
  // programmatic callers (such as pre-build headroom recovery) observe non-zero exit status.
  process.stderr.write(`Release cleanup skipped: ${String(error)}\n`);
  process.exitCode = 1;
});
