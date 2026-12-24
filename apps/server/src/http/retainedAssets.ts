// @effect-diagnostics nodeBuiltinImport:off - Plain file housekeeping beside the static route.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import * as ServerConfig from "../config.ts";

/**
 * Keeps the web app's files from earlier versions for a while.
 *
 * An update replaces the app's files, but a page that is already open, on a
 * phone for example, still runs the old version. The first time it opens
 * something it had not loaded yet it asks for a file the update removed, and
 * could only restart itself, which looked like a crash. Each version's files
 * are therefore copied here on start, and served once the app no longer has
 * them. File names contain a hash of the content, so versions never clash.
 */

/** A page left open longer than this restarts itself once instead. */
export const RETAINED_ASSET_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const RETAINED_ASSET_NAME = /^[\w-][\w.-]*\.(?:js|css|woff2)$/u;
const COMPRESSED_SUFFIX = ".br";

export const retainedAssetsDir = (stateDir: string) => NodePath.join(stateDir, "web-assets");

/** The file name when `relativePath` is one that may be kept, else null. */
export function retainableAssetName(relativePath: string): string | null {
  const [folder, name, ...rest] = relativePath.replaceAll("\\", "/").split("/");
  if (folder !== "assets" || name === undefined || rest.length > 0) return null;
  return RETAINED_ASSET_NAME.test(name) ? name : null;
}

/**
 * Copies the running version's files and drops those no version has used for
 * `RETAINED_ASSET_MAX_AGE_MS`. Where the build made a compressed copy only that
 * is kept, about a fifth of the size.
 */
export async function retainAssets(input: {
  readonly staticDir: string;
  readonly retainedDir: string;
  readonly now: number;
}): Promise<{ readonly copied: number; readonly removed: number }> {
  const source = NodePath.join(input.staticDir, "assets");
  const available = new Set(await NodeFSP.readdir(source));
  await NodeFSP.mkdir(input.retainedDir, { recursive: true });
  const retained = new Set(await NodeFSP.readdir(input.retainedDir));
  const usedAt = input.now / 1000;
  let copied = 0;
  for (const name of available) {
    if (!RETAINED_ASSET_NAME.test(name)) continue;
    const compressed = `${name}${COMPRESSED_SUFFIX}`;
    const file = available.has(compressed) ? compressed : name;
    const target = NodePath.join(input.retainedDir, file);
    if (!retained.has(file)) {
      // Renamed into place, so a half-written file is never served.
      const partial = `${target}.${process.pid}.partial`;
      await NodeFSP.writeFile(partial, await NodeFSP.readFile(NodePath.join(source, file)));
      await NodeFSP.rename(partial, target);
      copied += 1;
    }
    // Its age counts from the last version that used it.
    await NodeFSP.utimes(target, usedAt, usedAt);
    retained.delete(file);
  }
  let removed = 0;
  for (const name of retained) {
    const file = NodePath.join(input.retainedDir, name);
    const stats = await NodeFSP.lstat(file).catch(() => null);
    if (!stats?.isFile() || input.now - stats.mtimeMs < RETAINED_ASSET_MAX_AGE_MS) continue;
    await NodeFSP.rm(file, { force: true });
    removed += 1;
  }
  return { copied, removed };
}

/** An earlier version's file, as stored: compressed or not. */
export async function readRetainedAsset(
  retainedDir: string,
  name: string,
): Promise<{ readonly data: Uint8Array; readonly compressed: boolean } | null> {
  const read = (file: string) =>
    NodeFSP.readFile(NodePath.join(retainedDir, file)).catch(() => null);
  const compressed = await read(`${name}${COMPRESSED_SUFFIX}`);
  if (compressed) return { data: compressed, compressed: true };
  const data = await read(name);
  return data ? { data, compressed: false } : null;
}

/** Runs once per start, off the startup path. A failure only loses the convenience. */
export const startAssetRetention = Effect.gen(function* () {
  const { staticDir, stateDir } = yield* ServerConfig.ServerConfig;
  if (!staticDir) return;
  const now = yield* Clock.currentTimeMillis;
  const kept = yield* Effect.tryPromise(() =>
    retainAssets({ staticDir, retainedDir: retainedAssetsDir(stateDir), now }),
  );
  yield* Effect.logDebug("Kept this version's web app files.", kept);
}).pipe(
  Effect.catch((cause) =>
    Effect.logWarning("Could not keep this version's web app files.", { cause }),
  ),
);
