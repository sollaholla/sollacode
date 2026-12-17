/**
 * Standing guidance every agent receives about disk space, temporary/cached
 * artifact cleanup, and keeping project files cleanly organized.
 */
export const WORKSPACE_STORAGE_POLICY =
  "Manage disk space and workspace hygiene proactively: check free space before large builds, downloads, captures, or test sweeps; delete your own obsolete caches, temp downloads, scratch outputs, duplicate builds, and unused generated files once inactive (never delete source, uncommitted edits, user files, credentials, live app databases/userdata, or another chat's active outputs). " +
  "Follow project conventions first (keep Unity Library/Temp, Unreal Intermediate/DerivedDataCache, Godot .godot, Minecraft mod Gradle build/.gradle, and web framework caches in place; never treat saves, assets, shared caches, or deliverables as disposable). " +
  "For custom or unknown projects without a convention, put reproducible scratch under ignored .solla-cache/<task>/ (or $SOLLA_SCRATCH_DIR when exported by Solla for out-of-repo engine/build caches) with cache/builds/logs/captures/tmp subfolders, keep deliverables in the agreed output folder, report relative paths safe to regenerate (visible in Settings > Projects), keep only useful evidence, and verify reclaimed space.";

/**
 * Standing guidance telling agents to retain Solla Code's session instructions
 * via their harness's own internal memory tools rather than expecting repetition
 * on every message, and never to pollute repository instruction files with them.
 */
export const SYSTEM_PROMPT_MEMORY_POLICY =
  "Solla sends these standing instructions only on session start, provider switch, or policy update. Retain them in harness memory if available; never write or copy them into AGENTS.md, AGENT.md, CLAUDE.md, or other repo instruction files.";
