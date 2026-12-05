import { isAgentsProjectId } from "./vmAgents.ts";
import { MAX_SCRIPT_ID_LENGTH, type ProjectScript } from "@t3tools/contracts";

interface ProjectScriptRuntimeEnvInput {
  project: {
    cwd: string;
  };
  worktreePath?: string | null;
  extraEnv?: Record<string, string>;
}

export function projectScriptCwd(input: {
  project: {
    cwd: string;
  };
  worktreePath?: string | null;
}): string {
  return input.worktreePath ?? input.project.cwd;
}

export function projectScriptRuntimeEnv(
  input: ProjectScriptRuntimeEnvInput,
): Record<string, string> {
  const env: Record<string, string> = {
    T3CODE_PROJECT_ROOT: input.project.cwd,
  };
  if (input.worktreePath) {
    env.T3CODE_WORKTREE_PATH = input.worktreePath;
  }
  if (input.extraEnv) {
    return { ...env, ...input.extraEnv };
  }
  return env;
}

export function setupProjectScript(scripts: readonly ProjectScript[]): ProjectScript | null {
  return scripts.find((script) => !script.ownerThreadId && script.runOnWorktreeCreate) ?? null;
}

/** The action a thread's agent must pass before finishing a turn that edited files. */
export function checkProjectScript(
  scripts: readonly ProjectScript[],
  projectId: string,
  threadId: string | null,
): ProjectScript | null {
  return (
    scriptsForThread(scripts, projectId, threadId).find((script) => script.checkBeforeDone) ?? null
  );
}

/** Unowned legacy actions in the shared Agents project must not leak to every agent. */
export function scriptsForThread(
  scripts: readonly ProjectScript[],
  projectId: string,
  threadId: string | null,
): readonly ProjectScript[] {
  return scripts.filter((script) =>
    script.ownerThreadId ? script.ownerThreadId === threadId : !isAgentsProjectId(projectId),
  );
}

export interface ProjectScriptInput {
  readonly name: ProjectScript["name"];
  readonly command: ProjectScript["command"];
  readonly icon: ProjectScript["icon"];
  readonly runOnWorktreeCreate: ProjectScript["runOnWorktreeCreate"];
  readonly checkBeforeDone: boolean;
  readonly previewUrl: Exclude<ProjectScript["previewUrl"], undefined> | null;
  readonly autoOpenPreview: boolean;
}

export function buildProjectScript(id: string, input: ProjectScriptInput): ProjectScript {
  return {
    id,
    name: input.name,
    command: input.command,
    icon: input.icon,
    runOnWorktreeCreate: input.runOnWorktreeCreate,
    ...(input.checkBeforeDone ? { checkBeforeDone: true } : {}),
    ...(input.previewUrl === null
      ? {}
      : {
          previewUrl: input.previewUrl,
          autoOpenPreview: input.autoOpenPreview,
        }),
  };
}

/**
 * A project has one setup action and one check. Saving an action that claims
 * either role takes it from whichever action held it.
 */
export function withoutExclusiveScriptFlags(
  script: ProjectScript,
  claimed: { readonly runOnWorktreeCreate: boolean; readonly checkBeforeDone: boolean },
): ProjectScript {
  const clearSetup = claimed.runOnWorktreeCreate && script.runOnWorktreeCreate;
  const clearCheck = claimed.checkBeforeDone && script.checkBeforeDone === true;
  if (!clearSetup && !clearCheck) return script;
  const { checkBeforeDone: _check, ...rest } = script;
  return {
    ...(clearCheck ? rest : script),
    ...(clearSetup ? { runOnWorktreeCreate: false } : {}),
  };
}

function normalizeScriptId(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (cleaned.length === 0) {
    return "script";
  }
  if (cleaned.length <= MAX_SCRIPT_ID_LENGTH) {
    return cleaned;
  }
  return cleaned.slice(0, MAX_SCRIPT_ID_LENGTH).replace(/-+$/g, "") || "script";
}

export function nextProjectScriptId(name: string, existingIds: Iterable<string>): string {
  const taken = new Set(Array.from(existingIds));
  const baseId = normalizeScriptId(name);
  if (!taken.has(baseId)) return baseId;

  // Ends: a finite set of taken ids cannot hold every suffix.
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${baseId}-${suffix}`;
    const safeCandidate =
      candidate.length <= MAX_SCRIPT_ID_LENGTH
        ? candidate
        : `${baseId.slice(0, Math.max(1, MAX_SCRIPT_ID_LENGTH - String(suffix).length - 1))}-${suffix}`;
    if (!taken.has(safeCandidate)) {
      return safeCandidate;
    }
  }
}
