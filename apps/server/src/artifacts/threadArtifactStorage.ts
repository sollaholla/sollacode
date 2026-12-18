import * as NodeCrypto from "node:crypto";

import type { ThreadArtifactId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { encodeArtifactManifest, type ArtifactManifest } from "./ArtifactManifest.ts";
import { mapStorage, type RevisionRowType } from "./threadArtifactQueries.ts";
import {
  DEFAULT_ARTIFACT_ICON_SVG,
  isSafeArtifactDirectoryName,
  type ThreadArtifactPublishFile,
} from "./threadArtifactValidation.ts";

/** Names the default icon that existing artifacts were last brought up to. */
const DEFAULT_ICON_VERSION = "gear-1";
const DEFAULT_ICON_VERSION_FILE = ".default-icon-version";

export interface ArtifactStorageDeps {
  readonly fileSystem: FileSystem.FileSystem;
  readonly pathService: Path.Path;
  readonly artifactsDir: string;
}

/**
 * Artifacts published before the current default keep their old icon on disk,
 * so bring them up to date once. An icon the publisher supplied is never touched.
 */
export const migrateDefaultArtifactIcons = Effect.fn(
  "ThreadArtifactService.migrateDefaultArtifactIcons",
)(function* (deps: ArtifactStorageDeps & { readonly sql: SqlClient.SqlClient }) {
  const { sql, fileSystem, pathService, artifactsDir } = deps;
  const versionPath = pathService.join(artifactsDir, DEFAULT_ICON_VERSION_FILE);
  const appliedIconVersion = yield* fileSystem
    .readFileString(versionPath)
    .pipe(Effect.orElseSucceed(() => null));
  if (appliedIconVersion === DEFAULT_ICON_VERSION) {
    return;
  }
  yield* Effect.gen(function* () {
    const rows = yield* sql<{ readonly artifactId: string; readonly revision: number }>`
      SELECT artifact_id AS "artifactId", revision
      FROM thread_artifact_revisions
      WHERE icon_source = 'generated'
    `;
    yield* Effect.forEach(
      rows,
      (row) => {
        const revisionRoot = pathService.join(
          artifactsDir,
          row.artifactId,
          "revisions",
          String(row.revision),
        );
        return fileSystem
          .writeFileString(pathService.join(revisionRoot, "icon.svg"), DEFAULT_ARTIFACT_ICON_SVG)
          .pipe(Effect.ignore);
      },
      { discard: true },
    );
    yield* fileSystem.makeDirectory(artifactsDir, { recursive: true });
    yield* fileSystem.writeFileString(versionPath, DEFAULT_ICON_VERSION);
  }).pipe(Effect.ignore);
});

export const stageAndCommitRevisionFiles = Effect.fn(
  "ThreadArtifactService.stageAndCommitRevisionFiles",
)(function* (
  deps: ArtifactStorageDeps,
  input: {
    readonly artifactId: ThreadArtifactId;
    readonly revision: number;
    readonly entryPath: string;
    readonly normalizedFiles: ReadonlyArray<ThreadArtifactPublishFile>;
    readonly iconSvg: string;
  },
) {
  const { fileSystem, pathService, artifactsDir } = deps;
  const stagingDirectory = pathService.join(artifactsDir, ".staging", NodeCrypto.randomUUID());
  const revisionDirectory = pathService.join(
    artifactsDir,
    input.artifactId,
    "revisions",
    String(input.revision),
  );
  yield* fileSystem
    .makeDirectory(stagingDirectory, { recursive: true })
    .pipe(Effect.mapError(mapStorage("creating a staging directory")));
  const stageWrite = Effect.gen(function* () {
    for (const file of input.normalizedFiles) {
      const target = pathService.join(stagingDirectory, file.path);
      yield* fileSystem.makeDirectory(pathService.dirname(target), { recursive: true });
      yield* fileSystem.writeFile(target, file.bytes);
    }
    yield* fileSystem.writeFileString(
      pathService.join(stagingDirectory, "icon.svg"),
      input.iconSvg,
    );
    const manifest: ArtifactManifest = {
      version: 1,
      entryPath: input.entryPath,
      files: input.normalizedFiles.map((file) => ({
        path: file.path,
        contentType: file.contentType,
        byteLength: file.bytes.byteLength,
      })),
    };
    yield* fileSystem.writeFileString(
      pathService.join(stagingDirectory, ".manifest.json"),
      encodeArtifactManifest(manifest),
    );
    yield* fileSystem.makeDirectory(pathService.dirname(revisionDirectory), { recursive: true });
    yield* fileSystem.rename(stagingDirectory, revisionDirectory);
  }).pipe(Effect.mapError(mapStorage("writing immutable revision files")));
  yield* stageWrite.pipe(
    Effect.tapError(() =>
      fileSystem.remove(stagingDirectory, { recursive: true, force: true }).pipe(Effect.ignore),
    ),
  );
  return { revisionDirectory };
});

export const removePrunedRevisionDirectories = Effect.fn(
  "ThreadArtifactService.removePrunedRevisionDirectories",
)(function* (
  deps: ArtifactStorageDeps,
  artifactId: ThreadArtifactId,
  prunedRevisions: ReadonlyArray<RevisionRowType>,
) {
  const { fileSystem, pathService, artifactsDir } = deps;
  // Bytes after rows here, unlike delete: removing them first would lose old
  // revisions to a publish that then failed. A failed removal only strands
  // bytes the quota no longer counts, so it is logged rather than fatal.
  yield* Effect.forEach(
    prunedRevisions,
    (pruned) =>
      fileSystem
        .remove(pathService.join(artifactsDir, artifactId, "revisions", String(pruned.revision)), {
          recursive: true,
          force: true,
        })
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("could not remove a pruned artifact revision", {
              artifactId,
              revision: pruned.revision,
              cause,
            }),
          ),
        ),
    { discard: true },
  );
});

export const removeArtifactDirectory = Effect.fn("ThreadArtifactService.removeArtifactDirectory")(
  function* (
    deps: ArtifactStorageDeps,
    input: {
      readonly artifactId: string;
      readonly operation: string;
      readonly warningMessage: string;
      readonly warningContext: Record<string, unknown>;
    },
  ) {
    const { fileSystem, pathService, artifactsDir } = deps;
    if (!isSafeArtifactDirectoryName(pathService, input.artifactId)) {
      yield* Effect.logWarning(input.warningMessage, input.warningContext);
      return;
    }
    yield* fileSystem
      .remove(pathService.join(artifactsDir, input.artifactId), {
        recursive: true,
        force: true,
      })
      .pipe(Effect.mapError(mapStorage(input.operation)));
  },
);
