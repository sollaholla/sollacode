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
  },
});
const artifactPath = values.artifact?.trim() || undefined;
const releaseRoot = values["release-root"]?.trim() || undefined;
if (!artifactPath && !releaseRoot) throw new Error("--artifact or --release-root is required");
const configuredSettings = values.settings?.trim() || undefined;
const configuredHome = process.env.T3CODE_HOME?.trim() || undefined;
const settingsPath =
  configuredSettings ??
  NodePath.join(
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
  let cleanupError: unknown;
  try {
    if (releaseRoot) {
      await cleanupReleaseRoot({
        releaseRoot,
        ...(artifactPath ? { preserveArtifactPath: artifactPath } : {}),
        nowMs: Date.now(),
        isEnabled: () => storageCleanupEnabled(settingsPath),
        openPaths: openStoragePaths,
        onRemoved,
      });
    } else {
      await cleanupReleaseArtifacts({
        artifactPath: artifactPath!,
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
  // Cleanup is best effort and must never turn a healthy installation into a rollback.
  process.stderr.write(`Release cleanup skipped: ${String(error)}\n`);
});
