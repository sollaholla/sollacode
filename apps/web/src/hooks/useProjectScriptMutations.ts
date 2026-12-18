import {
  type EnvironmentId,
  type KeybindingCommand,
  type ProjectId,
  type ProjectScript,
  type ThreadId,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  mapAtomCommandResult,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { scriptsForThread } from "@t3tools/shared/projectScripts";
import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/unstable/reactivity";
import { useCallback } from "react";

import type {
  NewProjectScriptInput,
  ProjectScriptActionResult,
} from "../components/ProjectScriptsControl";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { isElectron } from "../env";
import { decodeProjectScriptKeybindingRule } from "../lib/projectScriptKeybindings";
import {
  buildProjectScript,
  commandForProjectScript,
  nextProjectScriptId,
  withoutExclusiveScriptFlags,
} from "../projectScripts";
import { projectEnvironment } from "../state/projects";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import type { Project } from "../types";

export interface UseProjectScriptMutationsInput {
  readonly environmentId: EnvironmentId;
  readonly project: Pick<Project, "id" | "workspaceRoot" | "scripts"> | null;
  readonly activeThreadId?: ThreadId | null;
}

export interface ProjectScriptMutations {
  readonly saveProjectScript: (input: NewProjectScriptInput) => Promise<ProjectScriptActionResult>;
  readonly updateProjectScript: (
    scriptId: string,
    input: NewProjectScriptInput,
  ) => Promise<ProjectScriptActionResult>;
  readonly deleteProjectScript: (scriptId: string) => Promise<ProjectScriptActionResult>;
}

/**
 * Shared CRUD persistence for project actions/scripts (including Electron
 * keybinding registration and exclusive setup/check flag arbitration).
 */
export function useProjectScriptMutations({
  environmentId,
  project,
  activeThreadId = null,
}: UseProjectScriptMutationsInput): ProjectScriptMutations {
  const updateProject = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  const upsertKeybinding = useAtomCommand(serverEnvironment.upsertKeybinding, {
    reportFailure: false,
  });

  const persistProjectScripts = useCallback(
    async (persistInput: {
      projectId: ProjectId;
      projectCwd: string;
      previousScripts: ReadonlyArray<ProjectScript>;
      nextScripts: ReadonlyArray<ProjectScript>;
      keybinding?: string | null;
      keybindingCommand: KeybindingCommand;
    }): Promise<AtomCommandResult<void, unknown>> => {
      const updateResult = mapAtomCommandResult(
        await updateProject({
          environmentId,
          input: {
            projectId: persistInput.projectId,
            scripts: persistInput.nextScripts,
          },
        }),
        () => undefined,
      );
      if (updateResult._tag === "Failure") {
        return updateResult;
      }

      const keybindingRule = decodeProjectScriptKeybindingRule({
        keybinding: persistInput.keybinding,
        command: persistInput.keybindingCommand,
      });

      if (isElectron && keybindingRule) {
        return mapAtomCommandResult(
          await upsertKeybinding({
            environmentId,
            input: keybindingRule,
          }),
          () => undefined,
        );
      }
      return updateResult;
    },
    [environmentId, updateProject, upsertKeybinding],
  );

  const saveProjectScript = useCallback(
    async (scriptInput: NewProjectScriptInput): Promise<AtomCommandResult<void, unknown>> => {
      if (!project) {
        return AsyncResult.success(undefined);
      }
      const existingScripts = project.scripts ?? [];
      const nextId = nextProjectScriptId(
        scriptInput.name,
        existingScripts.map((script) => script.id),
      );
      const nextScript = {
        ...buildProjectScript(nextId, scriptInput),
        ...(isAgentsProjectId(project.id) && activeThreadId
          ? { ownerThreadId: activeThreadId }
          : {}),
      };
      const nextScripts = [
        ...existingScripts.map((script) =>
          script.ownerThreadId === nextScript.ownerThreadId
            ? withoutExclusiveScriptFlags(script, scriptInput)
            : script,
        ),
        nextScript,
      ];

      return persistProjectScripts({
        projectId: project.id,
        projectCwd: project.workspaceRoot,
        previousScripts: existingScripts,
        nextScripts,
        keybinding: scriptInput.keybinding,
        keybindingCommand: commandForProjectScript(nextId),
      });
    },
    [activeThreadId, persistProjectScripts, project],
  );

  const updateProjectScript = useCallback(
    async (
      scriptId: string,
      scriptInput: NewProjectScriptInput,
    ): Promise<AtomCommandResult<void, unknown>> => {
      if (!project) {
        return AsyncResult.success(undefined);
      }
      const existingScripts = project.scripts ?? [];
      const existingScript = scriptsForThread(existingScripts, project.id, activeThreadId).find(
        (script) => script.id === scriptId,
      );
      if (!existingScript) {
        return AsyncResult.failure(Cause.fail(new Error("Script not found.")));
      }

      const updatedScript = {
        ...buildProjectScript(existingScript.id, scriptInput),
        ...(existingScript.ownerThreadId ? { ownerThreadId: existingScript.ownerThreadId } : {}),
      };
      const nextScripts = existingScripts.map((script) =>
        script.id === scriptId
          ? updatedScript
          : script.ownerThreadId === existingScript.ownerThreadId
            ? withoutExclusiveScriptFlags(script, scriptInput)
            : script,
      );

      return persistProjectScripts({
        projectId: project.id,
        projectCwd: project.workspaceRoot,
        previousScripts: existingScripts,
        nextScripts,
        keybinding: scriptInput.keybinding,
        keybindingCommand: commandForProjectScript(scriptId),
      });
    },
    [activeThreadId, persistProjectScripts, project],
  );

  const deleteProjectScript = useCallback(
    async (scriptId: string): Promise<AtomCommandResult<void, unknown>> => {
      if (!project) {
        return AsyncResult.success(undefined);
      }
      const existingScripts = project.scripts ?? [];
      if (
        !scriptsForThread(existingScripts, project.id, activeThreadId).some(
          (script) => script.id === scriptId,
        )
      ) {
        return AsyncResult.success(undefined);
      }
      const nextScripts = existingScripts.filter((script) => script.id !== scriptId);
      const deletedName = existingScripts.find((script) => script.id === scriptId)?.name;

      const result = await persistProjectScripts({
        projectId: project.id,
        projectCwd: project.workspaceRoot,
        previousScripts: existingScripts,
        nextScripts,
        keybinding: null,
        keybindingCommand: commandForProjectScript(scriptId),
      });
      if (result._tag === "Success") {
        toastManager.add({
          type: "success",
          title: `Deleted action "${deletedName ?? "Unknown"}"`,
        });
      } else if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not delete action",
            description: error instanceof Error ? error.message : "An unexpected error occurred.",
          }),
        );
      }
      return result;
    },
    [activeThreadId, persistProjectScripts, project],
  );

  return {
    saveProjectScript,
    updateProjectScript,
    deleteProjectScript,
  };
}
