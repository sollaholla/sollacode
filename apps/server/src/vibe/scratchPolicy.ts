/**
 * What Vibe agents may do on their own and when they ask the owner. These
 * strings are static so every Vibe prompt that embeds them stays cacheable.
 * See docs/user/vibe.md ("What agents do without asking").
 */

/**
 * Agents write disposable output here. Vibe adds it to the repository's
 * `info/exclude`, so status, snapshots, fingerprints and leftover commits skip it.
 */
export const VIBE_SCRATCH_DIR = ".solla-cache/";

/** Builders: where scratch goes and what hand-in does with everything else. */
export const VIBE_BUILDER_SCRATCH_RULE = `Scratch and temp files need no permission. Put them under \`${VIBE_SCRATCH_DIR}<task>/\` in your workspace, under \`$SOLLA_SCRATCH_DIR\` when exported (Solla retires it automatically with your worktree), or in a folder you create in the OS temp dir, and delete them when you are done. Vibe never commits \`${VIBE_SCRATCH_DIR}\`. Any other untracked file is committed at hand-in, and an untracked archive (.zip, .tar, .tgz and similar) outside \`${VIBE_SCRATCH_DIR}\` blocks hand-in.`;

/**
 * Advisors and reviewers without their own review worktree: the checkout is
 * the Builder's, so scratch only goes to the OS temp dir.
 */
export const VIBE_TEMP_SCRATCH_RULE =
  "Read-only commands are fine. Scratch files for your checks need no permission: put them under `$SOLLA_SCRATCH_DIR` when exported or in a folder you create in the OS temp dir and delete it before you finish.";

/**
 * Release agents: `.solla-cache/` is also safe, because the checkout
 * fingerprint that guards against release edits ignores it.
 */
export const VIBE_RELEASE_SCRATCH_RULE = `Scratch files for your checks need no permission: put them under \`${VIBE_SCRATCH_DIR}\`, under \`$SOLLA_SCRATCH_DIR\` when exported, or in a folder you create in the OS temp dir, and delete them before you finish.`;

/** Every Vibe role that can ask the owner: ask only when truly blocked. */
export const VIBE_ASK_ONLY_WHEN_BLOCKED =
  "Use sensible defaults for minor choices and mention them. Ask the owner only when you are truly blocked on something only they can decide: accepting or pausing the item, a credential or sign-in, an external send, publish, push or purchase, live user data, or a scope choice the brief leaves open. Never ask before using scratch or temp files, or before running the project's own test, lint, typecheck or build commands in your workspace.";
