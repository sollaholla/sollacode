/**
 * Standing guidance every agent receives about disk space, temporary/cached
 * artifact cleanup, and keeping project files cleanly organized.
 */
export const WORKSPACE_STORAGE_POLICY =
  "Manage disk space and project organization proactively: check available storage before large builds, downloads, captures, or test sweeps; clean up your own obsolete caches, temporary downloads, scratch outputs, duplicate build artifacts, and unused generated files once they are no longer actively in use (never delete source code, uncommitted changes, user files, credentials, live app databases/userdata, or another chat's active outputs); and keep project files neatly organized in their proper directories rather than leaving stray files in the repo root or temp folders. " +
  "Follow project conventions and tool defaults first. Keep Unity Library/Temp, Unreal Intermediate/DerivedDataCache, Godot .godot, Minecraft mod Gradle build/.gradle and web framework caches in their normal project locations. Never treat saves, assets, shared caches, release builds or final deliverables as disposable. " +
  "For custom or unknown projects without a convention, put reproducible scratch data under an ignored .solla-cache/<task>/ (or under $SOLLA_SCRATCH_DIR when exported by Solla for out-of-repo engine/build caches) with cache, builds, logs, captures and tmp subfolders as needed. Keep deliverables separately in the agreed output folder. Report relative paths and what is safe to regenerate so people can find them in Settings > Projects. Protect active, shared and unknown files, keep only useful evidence and verify reclaimed space.";

/**
 * Standing guidance telling agents to retain Solla Code's session instructions
 * via their harness's own internal memory tools rather than expecting repetition
 * on every message, and never to pollute repository instruction files with them.
 */
export const SYSTEM_PROMPT_MEMORY_POLICY =
  "Solla only sends these standing system instructions when a session starts, when the provider switches, or when the instructions change—not on every message. Remember them for the session and store them with your harness's internal memory tools if available, but never write or copy them into an AGENTS.md, AGENT.md, CLAUDE.md, or other repository instruction file.";
