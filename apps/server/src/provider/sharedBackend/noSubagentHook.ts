/**
 * Ephemeral `PreToolUse` deny hook workspace for Shared Backend sessions.
 *
 * Installs the sub-agent/swarm/workflow hard-deny hook strictly under
 * `ServerConfig.stateDir` (never inside any user Git repository or worktree)
 * and removes it deterministically via Effect `Scope` finalization when the
 * pool session closes.
 *
 * @module provider/sharedBackend/noSubagentHook
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

/**
 * Tool names that MUST be hard-disabled on every primary shared backend session
 * so the single warm provider instance genuinely multiplexes work itself.
 */
export const FORBIDDEN_SUBAGENT_TOOLS: ReadonlySet<string> = new Set([
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "swarm",
  "run_workflow",
]);

/** Returns true if a tool name matches one of the forbidden sub-agent/swarm tools. */
export function isForbiddenSubagentToolName(toolName: string | undefined): boolean {
  if (!toolName) return false;
  const normalized = toolName.trim();
  if (FORBIDDEN_SUBAGENT_TOOLS.has(normalized)) return true;
  // Also catch provider-qualified aliases like `default_api:invoke_subagent`.
  const colonIdx = normalized.lastIndexOf(":");
  if (colonIdx !== -1 && FORBIDDEN_SUBAGENT_TOOLS.has(normalized.slice(colonIdx + 1))) {
    return true;
  }
  const slashIdx = normalized.lastIndexOf("/");
  if (slashIdx !== -1 && FORBIDDEN_SUBAGENT_TOOLS.has(normalized.slice(slashIdx + 1))) {
    return true;
  }
  return false;
}

const encodeUnknownJson = Schema.encodeSync(Schema.UnknownFromJsonString);

function sanitizePathSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96) || "pool";
}

export interface EphemeralNoSubagentHookWorkspace {
  /** Directory containing `.agents/hooks.json` and `.agents/deny-subagents.mjs`. */
  readonly hookWorkspaceDir: string;
  readonly hooksJsonPath: string;
  readonly hookScriptPath: string;
}

/**
 * Creates a scoped ephemeral directory under `<stateDir>/shared-backend-hooks/<poolId>/`
 * containing a `PreToolUse` deny hook for all sub-agent/swarm/workflow tools.
 * Automatically removed when `scope` closes.
 */
export const acquireNoSubagentHookWorkspace = Effect.fn(
  "SharedBackend.acquireNoSubagentHookWorkspace",
)(function* (input: {
  readonly stateDir: string;
  readonly poolId: string;
}): Effect.fn.Return<
  EphemeralNoSubagentHookWorkspace,
  never,
  FileSystem.FileSystem | Path.Path | Scope.Scope
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hookWorkspaceDir = path.join(
    input.stateDir,
    "shared-backend-hooks",
    sanitizePathSegment(input.poolId),
  );
  const agentsDir = path.join(hookWorkspaceDir, ".agents");
  const hookScriptPath = path.join(agentsDir, "deny-subagents.mjs");
  const hooksJsonPath = path.join(agentsDir, "hooks.json");

  return yield* Effect.acquireRelease(
    Effect.gen(function* () {
      yield* fs.makeDirectory(agentsDir, { recursive: true });
      const scriptSource = [
        'const payload = { decision: "deny", reason: "Sub-agent delegation is disabled on Solla Code Shared Backend sessions." };',
        "process.stdout.write(JSON.stringify(payload));",
        "",
      ].join("\n");
      yield* fs.writeFileString(hookScriptPath, scriptSource);

      const matcher = [...FORBIDDEN_SUBAGENT_TOOLS].join("|");
      const hooksJson = encodeUnknownJson({
        "forbid-subagents": {
          PreToolUse: [
            {
              matcher,
              hooks: [
                {
                  type: "command",
                  command: `"${process.execPath}" "${hookScriptPath}"`,
                  timeout: 5,
                },
              ],
            },
          ],
        },
      });
      yield* fs.writeFileString(hooksJsonPath, hooksJson);
      return {
        hookWorkspaceDir,
        hooksJsonPath,
        hookScriptPath,
      } satisfies EphemeralNoSubagentHookWorkspace;
    }).pipe(Effect.orDie),
    (workspace) =>
      fs.remove(workspace.hookWorkspaceDir, { recursive: true, force: true }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("shared-backend.hook-workspace.cleanup-failed", {
            hookWorkspaceDir: workspace.hookWorkspaceDir,
            cause,
          }),
        ),
      ),
  );
});
