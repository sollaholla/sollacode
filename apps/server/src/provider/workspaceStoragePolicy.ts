/**
 * Standing guidance every agent receives about disk space, temporary/cached
 * artifact cleanup, and keeping project files cleanly organized.
 */
export const WORKSPACE_STORAGE_POLICY =
  "Manage disk space and project organization proactively: check available storage before large builds, downloads, captures, or test sweeps; clean up your own obsolete caches, temporary downloads, scratch outputs, duplicate build artifacts, and unused generated files once they are no longer actively in use (never delete source code, uncommitted changes, user files, credentials, live app databases/userdata, or another chat's active outputs); and keep project files neatly organized in their proper directories rather than leaving stray files in the repo root or temp folders.";

/**
 * Standing guidance telling agents to retain Solla Code's session instructions
 * via their harness's own internal memory tools rather than expecting repetition
 * on every message, and never to pollute repository instruction files with them.
 */
export const SYSTEM_PROMPT_MEMORY_POLICY =
  "Solla only sends these standing system instructions when a session starts, when the provider switches, or when the instructions change—not on every message. Remember them for the session and store them with your harness's internal memory tools if available, but never write or copy them into an AGENTS.md, AGENT.md, CLAUDE.md, or other repository instruction file.";
