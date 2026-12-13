// @effect-diagnostics nodeBuiltinImport:off - Ownership, mode and real-path checks need synchronous Node fs calls.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

function currentUid(): number {
  try {
    return NodeOS.userInfo().uid;
  } catch {
    // Some sandboxes have no user database entry.
    return -1;
  }
}

/**
 * Where a Codex review runs. Codex reads `.codex/config.toml` from its working
 * directory and that directory's ancestors, so the review directory must have
 * no checkout above it. The per-user temporary root has none, unlike the
 * server state directory, which a dev server keeps inside its own checkout.
 */
export function defaultReviewWorkingDirectory(): string {
  const uid = currentUid();
  return NodePath.join(
    NodeOS.tmpdir(),
    uid >= 0 ? `solla-codex-review-${uid}` : "solla-codex-review",
  );
}

/** True when `child` is `parent` or lies beneath it. Both should be real paths. */
export function isSameOrInside(child: string, parent: string): boolean {
  const relative = NodePath.relative(parent, child);
  if (relative === "") return true;
  if (NodePath.isAbsolute(relative)) return false;
  return relative !== ".." && !relative.startsWith(`..${NodePath.sep}`);
}

/**
 * Creates or reuses the review directory and returns it only when it is safe
 * to run Codex in: a real directory (not a link or junction) owned by this
 * user with no group or other access, empty, and not the reviewed checkout or
 * inside it. On a shared temporary root another user could otherwise pre-create
 * the path and add configuration later.
 */
export function prepareReviewWorkingDirectory(
  directory: string,
  checkout: string,
  uid: number = currentUid(),
): string | undefined {
  try {
    const real = preparePrivateDirectory(directory, uid);
    if (real === undefined || NodeFS.readdirSync(real).length > 0) return undefined;
    if (isSameOrInside(real, NodeFS.realpathSync.native(checkout))) return undefined;
    return real;
  } catch {
    return undefined;
  }
}

/**
 * Creates or reuses a directory only this user can reach and returns its real
 * path: a real directory (not a link or junction) owned by this user with no
 * group or other access. Undefined when that cannot be proven.
 */
export function preparePrivateDirectory(
  directory: string,
  uid: number = currentUid(),
): string | undefined {
  // POSIX temp roots can be shared, so ownership must be provable there.
  // Windows has no uid; its per-user %TEMP% is protected by profile ACLs.
  const windows = NodePath.sep === "\\";
  if (!windows && uid < 0) return undefined;
  try {
    try {
      NodeFS.mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
    }
    const stat = NodeFS.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return undefined;
    if (!windows) {
      if (stat.uid !== uid) return undefined;
      if ((stat.mode & 0o077) !== 0) {
        NodeFS.chmodSync(directory, 0o700);
        if ((NodeFS.lstatSync(directory).mode & 0o077) !== 0) return undefined;
      }
    }
    return NodeFS.realpathSync.native(directory);
  } catch {
    return undefined;
  }
}
