// @effect-diagnostics nodeBuiltinImport:off - Standalone post-install entry point.
// @effect-diagnostics globalDate:off - Detached Node CLI has no Effect runtime.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  cleanupReleaseArtifacts,
  cleanupReleaseRoot,
  type RemovedReleaseArtifact,
} from "./storage/releaseRetention.ts";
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

function parseKeepReleasesOption(rawValue: string | undefined): number | undefined {
  if (rawValue === undefined) return undefined;
  const trimmed = rawValue.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new RangeError(`Invalid --keep-releases value: ${JSON.stringify(rawValue)}`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new RangeError(`Invalid --keep-releases value: ${JSON.stringify(rawValue)}`);
  }
  return parsed;
}

async function maintainRelease() {
  const keepReleases = parseKeepReleasesOption(values["keep-releases"]);
  const storageProbePath = releaseRoot ?? NodePath.dirname(artifactPath!);
  const beforeBytes = await availableStorageBytes(storageProbePath);
  const removed: Array<RemovedReleaseArtifact> = [];
  const onRemoved = (entry: RemovedReleaseArtifact) => {
    removed.push(entry);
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
      });
    } else {
      await cleanupReleaseArtifacts({
        artifactPath: artifactPath!,
        ...(keepReleases !== undefined ? { keepReleases } : {}),
        nowMs: Date.now(),
        isEnabled: () => storageCleanupEnabled(settingsPath),
        openPaths: openStoragePaths,
        onRemoved,
      });
    }
  } catch (error: unknown) {
    cleanupError = error;
  }

  if (cleanupError === undefined || removed.length > 0) {
    const afterBytes = await availableStorageBytes(storageProbePath).catch(() => beforeBytes);
    process.stdout.write(
      `${JSON.stringify({ event: "release storage cleanup", removed, availableBytesDelta: afterBytes - beforeBytes })}\n`,
    );
  }
  if (cleanupError !== undefined) {
    throw cleanupError;
  }
}

void maintainRelease().catch((error: unknown) => {
  // Post-install shell callers use `|| true` so cleanup never triggers a rollback, while
  // programmatic callers (such as pre-build headroom recovery) observe non-zero exit status.
  process.stderr.write(`Release cleanup skipped: ${String(error)}\n`);
  process.exitCode = 1;
});
