// @effect-diagnostics nodeBuiltinImport:off - The per-user temporary root and path containment come from Node.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/**
 * Where a Codex review runs. Codex reads `.codex/config.toml` from its working
 * directory and that directory's ancestors, so the review directory must have
 * no checkout above it. The per-user temporary root has none, unlike the
 * server state directory, which a dev server keeps inside its own checkout.
 */
export function defaultReviewWorkingDirectory(): string {
  let uid = -1;
  try {
    uid = NodeOS.userInfo().uid;
  } catch {
    // Some sandboxes have no user database entry; the temp root is still per user.
  }
  return NodePath.join(
    NodeOS.tmpdir(),
    uid >= 0 ? `solla-codex-review-${uid}` : "solla-codex-review",
  );
}

/** True when `child` is `parent` or lies beneath it. */
export function isSameOrInside(child: string, parent: string): boolean {
  const relative = NodePath.relative(NodePath.resolve(parent), NodePath.resolve(child));
  return relative === "" || (!relative.startsWith("..") && !NodePath.isAbsolute(relative));
}
