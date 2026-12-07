// @effect-diagnostics nodeBuiltinImport:off - Spill path hashing and symlink lstat verification require Node crypto and fs/promises.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import type { ThreadId } from "@t3tools/contracts";
import { isPathWithinCanonicalRoot } from "@t3tools/shared/fileView";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export class OversizedTurnInputSpillError extends Schema.TaggedErrorClass<OversizedTurnInputSpillError>()(
  "OversizedTurnInputSpillError",
  {
    message: Schema.String,
  },
) {}

export const OVERSIZED_TURN_INPUTS_DIR = "oversized-turn-inputs";

const SAFE_SPILL_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

/**
 * Turns an arbitrary thread or message identifier into a single safe directory
 * or file stem under `oversized-turn-inputs`. Normal UUID/slug identifiers stay
 * readable; any traversal, separator, control, or overly long identifier is
 * sanitized with a deterministic SHA-256 suffix so distinct inputs never collide.
 */
export function sanitizeOversizedTurnSpillSegment(raw: string, fallbackPrefix: string): string {
  if (SAFE_SPILL_SEGMENT_RE.test(raw) && !raw.includes("..")) {
    return raw;
  }
  const cleaned = raw
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/\.+/g, ".")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 32);
  const digest = NodeCrypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
  const prefix = cleaned.length > 0 ? cleaned : fallbackPrefix;
  return `${prefix}-${digest}`;
}

export function resolveOversizedTurnInputRoot(path: Path.Path, stateDir: string): string {
  return path.resolve(stateDir, OVERSIZED_TURN_INPUTS_DIR);
}

export function resolveOversizedTurnInputThreadDir(
  path: Path.Path,
  stateDir: string,
  threadId: ThreadId,
): string | null {
  const root = resolveOversizedTurnInputRoot(path, stateDir);
  const segment = sanitizeOversizedTurnSpillSegment(String(threadId), "thread");
  const candidate = path.resolve(root, segment);
  if (candidate === root || !isPathWithinCanonicalRoot(candidate, root)) {
    return null;
  }
  return candidate;
}

export function resolveOversizedTurnInputFilePath(
  path: Path.Path,
  stateDir: string,
  threadId: ThreadId,
  fileStem: string,
): string | null {
  const threadDir = resolveOversizedTurnInputThreadDir(path, stateDir, threadId);
  if (threadDir === null) return null;
  const safeStem = sanitizeOversizedTurnSpillSegment(fileStem, "turn");
  const target = path.resolve(threadDir, `${safeStem}.txt`);
  if (target === threadDir || !isPathWithinCanonicalRoot(target, threadDir)) {
    return null;
  }
  return target;
}

/**
 * Spills an oversized turn prompt strictly inside `<stateDir>/oversized-turn-inputs/<safeThreadId>/`,
 * verifying both lexical and post-realpath symlink containment before writing.
 */
export const writeOversizedTurnInputSpill = Effect.fn("writeOversizedTurnInputSpill")(
  function* (input: {
    readonly stateDir: string;
    readonly threadId: ThreadId;
    readonly fileStem: string;
    readonly text: string;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = resolveOversizedTurnInputRoot(path, input.stateDir);
    const target = resolveOversizedTurnInputFilePath(
      path,
      input.stateDir,
      input.threadId,
      input.fileStem,
    );
    if (target === null) {
      return yield* new OversizedTurnInputSpillError({
        message: "Invalid oversized turn input spill path.",
      });
    }
    const threadDir = path.dirname(target);
    yield* fileSystem.makeDirectory(root, { recursive: true });
    yield* fileSystem.makeDirectory(threadDir, { recursive: true });

    const canonicalRoot = yield* fileSystem.realPath(root);
    const canonicalThreadDir = yield* fileSystem.realPath(threadDir);
    if (
      canonicalThreadDir === canonicalRoot ||
      !isPathWithinCanonicalRoot(canonicalThreadDir, canonicalRoot)
    ) {
      return yield* new OversizedTurnInputSpillError({
        message: "Refused to write oversized turn input outside stateDir.",
      });
    }

    const existingStat = yield* Effect.tryPromise(() => NodeFSP.lstat(target)).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (existingStat !== null && existingStat.isSymbolicLink()) {
      return yield* new OversizedTurnInputSpillError({
        message: "Refused to overwrite symbolic link in oversized turn input directory.",
      });
    }

    yield* fileSystem.writeFileString(target, input.text);
    return target;
  },
);

/**
 * Deletes all spilled oversized turn inputs for a deleted thread without
 * following symbolic links outside `<stateDir>/oversized-turn-inputs`.
 */
export const removeOversizedTurnInputsForThread = Effect.fn("removeOversizedTurnInputsForThread")(
  function* (input: { readonly stateDir: string; readonly threadId: ThreadId }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = resolveOversizedTurnInputRoot(path, input.stateDir);
    const threadDir = resolveOversizedTurnInputThreadDir(path, input.stateDir, input.threadId);
    if (threadDir === null) return;

    const dirStat = yield* Effect.tryPromise(() => NodeFSP.lstat(threadDir)).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (dirStat === null) return;
    if (dirStat.isSymbolicLink()) {
      yield* fileSystem.remove(threadDir, { force: true });
      return;
    }

    const canonicalRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
    const canonicalThreadDir = yield* fileSystem
      .realPath(threadDir)
      .pipe(Effect.orElseSucceed(() => null));
    if (
      canonicalThreadDir === null ||
      canonicalThreadDir === canonicalRoot ||
      !isPathWithinCanonicalRoot(canonicalThreadDir, canonicalRoot)
    ) {
      return;
    }

    yield* fileSystem.remove(threadDir, { recursive: true, force: true });
  },
);
