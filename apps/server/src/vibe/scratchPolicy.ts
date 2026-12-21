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
export const VIBE_BUILDER_SCRATCH_RULE = `Scratch/temp files and verification screenshots need no permission: put them under \`${VIBE_SCRATCH_DIR}<task>/\`, \`$SOLLA_SCRATCH_DIR\`, or an OS temp folder, share visuals via \`display_image\`, and delete scratch when done. Vibe ignores \`${VIBE_SCRATCH_DIR}\`; other untracked files commit at hand-in, and untracked archives (.zip/.tar/.tgz) or unrequested repo docs screenshots block hand-in.`;

/**
 * Advisors and reviewers without their own review worktree: the checkout is
 * the Builder's, so scratch only goes to the OS temp dir.
 */
export const VIBE_TEMP_SCRATCH_RULE =
  "Read-only commands and OS temp scratch files or verification screenshots (or `$SOLLA_SCRATCH_DIR` when exported; share visuals via `display_image`) need no permission; delete your temp folder before finishing.";

/**
 * Release agents: `.solla-cache/` is also safe, because the checkout
 * fingerprint that guards against release edits ignores it.
 */
export const VIBE_RELEASE_SCRATCH_RULE = `Scratch files and verification screenshots need no permission: use \`${VIBE_SCRATCH_DIR}\`, \`$SOLLA_SCRATCH_DIR\` when exported, or an OS temp folder you create (share visuals via \`display_image\`), and delete them before finishing.`;

/** Every Vibe role that can ask the owner: ask only when truly blocked. */
export const VIBE_ASK_ONLY_WHEN_BLOCKED =
  "Use sensible defaults for minor choices and note them. Before asking, check the brief, existing project conventions, current tool status and recorded receipts. Resolve routine choices yourself. Reuse a valid receipt for the same revision when permitted. Never repeat a recorded submission, ask the owner to resolve ordinary reviewer routing, or treat an interruption as permission to restart cancelled work. Ask the owner only when blocked on an owner decision: accepting/pausing the item, credentials/sign-in, external send/publish/push/purchase, live user data, or an open brief scope choice. Never ask before using scratch/temp files or running project tests, lint, typecheck, or builds.";
