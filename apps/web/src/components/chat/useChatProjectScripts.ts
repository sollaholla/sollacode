import {
  CommandId,
  MessageId,
  type EnvironmentId,
  type KeybindingCommand,
  type ModelSelection,
  type OrchestrationThreadActivity,
  type ProjectId,
  type ProjectScript,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ScopedThreadRef,
  type ServerProvider,
  type TerminalOpenInput,
  type ThreadId,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  mapAtomCommandResult,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { liveBackgroundTasks } from "@t3tools/client-runtime/state/thread-activity";
import { backgroundHeldMessageId, backgroundSendInterruption } from "@t3tools/shared/heldMessages";
import { projectScriptRuntimeEnv, scriptsForThread } from "@t3tools/shared/projectScripts";
import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/unstable/reactivity";
import { useCallback, useMemo, type Dispatch, type RefObject, type SetStateAction } from "react";

import { isElectron } from "../../env";
import { decodeProjectScriptKeybindingRule } from "~/lib/projectScriptKeybindings";
import { newMessageId } from "~/lib/utils";
import { projectActionRequestMessage } from "../../projectActionRequest";
import {
  buildProjectScript,
  commandForProjectScript,
  nextProjectScriptId,
  resolveProjectScriptTerminalTarget,
  withoutExclusiveScriptFlags,
} from "../../projectScripts";
import {
  THREAD_TERMINAL_SURFACE_ID,
  useRightPanelStore,
  type RightPanelSurface,
} from "../../rightPanelStore";
import { readThreadShells } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { requestTerminalGeometryActivation } from "../../terminalGeometryActivation";
import { useTerminalUiStateStore } from "../../terminalUiStateStore";
import { DEFAULT_THREAD_TERMINAL_ID, type Project, type Thread } from "../../types";
import type { NewProjectScriptInput, ProjectActionAgentRequest } from "../ProjectScriptsControl";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useProjectActionReadyNotice } from "../useProjectActionReadyNotice";
import type { ChatComposerHandle } from "./ChatComposer";
import { formatOutgoingPrompt } from "./chatViewHelpers";

const SCRIPT_TERMINAL_COLS = 120;
const SCRIPT_TERMINAL_ROWS = 30;

export interface UseChatProjectScriptsInput {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly activeProject: Project | null;
  readonly activeThread: Thread | null | undefined;
  readonly activeThreadId: ThreadId | null;
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly isServerThread: boolean;
  readonly gitCwd: string | null;
  readonly liveThreadActivities: ReadonlyArray<OrchestrationThreadActivity> | undefined;
  readonly rightPanelSurfaces: ReadonlyArray<RightPanelSurface>;
  readonly activeKnownTerminalIds: ReadonlyArray<string>;
  readonly panelTerminalIds: ReadonlySet<string>;
  readonly runningTerminalIds: ReadonlyArray<string>;
  readonly activeTerminalId: string;
  readonly terminalMainSurfaceActive: boolean;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly providerStatuses: ReadonlyArray<ServerProvider>;
  readonly sideChatChildren: ReadonlyArray<{ readonly threadId: ThreadId; readonly title: string }>;
  readonly composerRef: RefObject<ChatComposerHandle | null>;
  readonly setLastInvokedScriptByProjectId: Dispatch<SetStateAction<Record<string, string>>>;
  readonly setTerminalUiLaunchContext: (context: {
    readonly threadId: ThreadId;
    readonly cwd: string;
    readonly worktreePath: string | null;
  }) => void;
  readonly setTerminalFocusRequestId: Dispatch<SetStateAction<number>>;
  readonly storeSetMainSurface: (threadRef: ScopedThreadRef, surface: "chat" | "terminal") => void;
  readonly persistLocalDraftThread: () => Promise<unknown>;
  readonly openTerminalWithRollback: (
    threadRef: ScopedThreadRef,
    terminalId: string,
    input: TerminalOpenInput,
    rollback?: () => void,
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly writeTerminal: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly threadId: ThreadId;
      readonly terminalId: string;
      readonly data: string;
    };
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly setThreadError: (threadId: ThreadId, error: string | null) => void;
  readonly backgroundInterruptionFor: (
    modelSelection: ModelSelection,
    outgoingText: string,
  ) => ReturnType<typeof backgroundSendInterruption>;
  readonly startThreadTurn: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly commandId?: CommandId;
      readonly threadId: ThreadId;
      readonly message: {
        readonly messageId: MessageId;
        readonly role: "user";
        readonly text: string;
        readonly attachments: [];
      };
      readonly modelSelection?: ModelSelection;
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
      readonly createdAt: string;
    };
  }) => Promise<AtomCommandResult<unknown, unknown>>;
}

export interface ChatProjectScriptsActions {
  readonly runProjectScript: (
    script: ProjectScript,
    options?: {
      cwd?: string;
      env?: Record<string, string>;
      worktreePath?: string | null;
      preferNewTerminal?: boolean;
      rememberAsLastInvoked?: boolean;
    },
  ) => Promise<void>;
  readonly saveProjectScript: (
    input: NewProjectScriptInput,
  ) => Promise<AtomCommandResult<void, unknown>>;
  readonly updateProjectScript: (
    scriptId: string,
    input: NewProjectScriptInput,
  ) => Promise<AtomCommandResult<void, unknown>>;
  readonly deleteProjectScript: (scriptId: string) => Promise<AtomCommandResult<void, unknown>>;
  readonly projectActionAgentRequest: ProjectActionAgentRequest | undefined;
}

/**
 * Owns project action/script execution, CRUD persistence (including Electron
 * keybinding registration), ready notices, and AI-assisted action creation.
 */
export function useChatProjectScripts(
  input: UseChatProjectScriptsInput,
): ChatProjectScriptsActions {
  const {
    environmentId,
    routeThreadKey,
    activeProject,
    activeThread,
    activeThreadId,
    activeThreadRef,
    isServerThread,
    gitCwd,
    liveThreadActivities,
    rightPanelSurfaces,
    activeKnownTerminalIds,
    panelTerminalIds,
    runningTerminalIds,
    activeTerminalId,
    terminalMainSurfaceActive,
    runtimeMode,
    interactionMode,
    providerStatuses,
    sideChatChildren,
    composerRef,
    setLastInvokedScriptByProjectId,
    setTerminalUiLaunchContext,
    setTerminalFocusRequestId,
    storeSetMainSurface,
    persistLocalDraftThread,
    openTerminalWithRollback,
    writeTerminal,
    setThreadError,
    backgroundInterruptionFor,
    startThreadTurn,
  } = input;

  const updateProject = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  const upsertKeybinding = useAtomCommand(serverEnvironment.upsertKeybinding, {
    reportFailure: false,
  });

  const runProjectScript = useCallback(
    async (
      script: ProjectScript,
      options?: {
        cwd?: string;
        env?: Record<string, string>;
        worktreePath?: string | null;
        preferNewTerminal?: boolean;
        rememberAsLastInvoked?: boolean;
      },
    ) => {
      if (!activeThreadId || !activeProject || !activeThread) return;
      if (!scriptsForThread([script], activeProject.id, activeThreadId).length) return;
      if (options?.rememberAsLastInvoked !== false) {
        setLastInvokedScriptByProjectId((current) => {
          if (current[activeProject.id] === script.id) return current;
          return { ...current, [activeProject.id]: script.id };
        });
      }
      const targetCwd = options?.cwd ?? gitCwd ?? activeProject.workspaceRoot;
      const panelTerminalSurface = rightPanelSurfaces.find(
        (surface): surface is Extract<RightPanelSurface, { kind: "terminal" }> =>
          surface.kind === "terminal",
      );
      const { terminalId: targetTerminalId, shouldCreateNewTerminal } =
        resolveProjectScriptTerminalTarget({
          panelActiveTerminalId: panelTerminalSurface?.activeTerminalId ?? null,
          fallbackActiveTerminalId: activeTerminalId || null,
          knownTerminalIds: activeKnownTerminalIds,
          panelTerminalIds: [...panelTerminalIds],
          runningTerminalIds,
          defaultTerminalId: DEFAULT_THREAD_TERMINAL_ID,
          ...(options?.preferNewTerminal !== undefined
            ? { preferNewTerminal: options.preferNewTerminal }
            : {}),
        });
      const targetWorktreePath = options?.worktreePath ?? activeThread.worktreePath ?? null;

      setTerminalUiLaunchContext({
        threadId: activeThreadId,
        cwd: targetCwd,
        worktreePath: targetWorktreePath,
      });
      if (!activeThreadRef) {
        return;
      }
      if (terminalMainSurfaceActive) {
        storeSetMainSurface(activeThreadRef, "chat");
      }
      setTerminalFocusRequestId((value) => value + 1);

      const runtimeEnv = projectScriptRuntimeEnv({
        project: {
          cwd: activeProject.workspaceRoot,
        },
        worktreePath: targetWorktreePath,
        ...(options?.env ? { extraEnv: options.env } : {}),
      });
      const openTerminalInput: TerminalOpenInput = shouldCreateNewTerminal
        ? {
            threadId: activeThreadId,
            terminalId: targetTerminalId,
            cwd: targetCwd,
            ...(targetWorktreePath !== null ? { worktreePath: targetWorktreePath } : {}),
            env: runtimeEnv,
            cols: SCRIPT_TERMINAL_COLS,
            rows: SCRIPT_TERMINAL_ROWS,
          }
        : {
            threadId: activeThreadId,
            terminalId: targetTerminalId,
            cwd: targetCwd,
            ...(targetWorktreePath !== null ? { worktreePath: targetWorktreePath } : {}),
            env: runtimeEnv,
          };

      requestTerminalGeometryActivation(activeThreadRef, targetTerminalId, "right-panel");
      useTerminalUiStateStore.getState().ensureTerminal(activeThreadRef, targetTerminalId);
      useRightPanelStore.getState().openTerminal(activeThreadRef, targetTerminalId);
      void persistLocalDraftThread();

      const openResult = await openTerminalWithRollback(
        activeThreadRef,
        targetTerminalId,
        openTerminalInput,
        shouldCreateNewTerminal
          ? () =>
              useRightPanelStore
                .getState()
                .closeTerminal(activeThreadRef, THREAD_TERMINAL_SURFACE_ID, targetTerminalId)
          : undefined,
      );
      if (openResult._tag === "Failure") {
        if (!isAtomCommandInterrupted(openResult)) {
          const error = squashAtomCommandFailure(openResult);
          setThreadError(
            activeThreadId,
            error instanceof Error ? error.message : `Failed to run script "${script.name}".`,
          );
        }
        return;
      }

      const writeResult = await writeTerminal({
        environmentId,
        input: {
          threadId: activeThreadId,
          terminalId: targetTerminalId,
          data: `${script.command}\r`,
        },
      });
      if (writeResult._tag === "Failure" && !isAtomCommandInterrupted(writeResult)) {
        const error = squashAtomCommandFailure(writeResult);
        setThreadError(
          activeThreadId,
          error instanceof Error ? error.message : `Failed to run script "${script.name}".`,
        );
      }
    },
    [
      activeKnownTerminalIds,
      activeProject,
      activeTerminalId,
      activeThread,
      activeThreadId,
      activeThreadRef,
      environmentId,
      gitCwd,
      openTerminalWithRollback,
      panelTerminalIds,
      persistLocalDraftThread,
      rightPanelSurfaces,
      runningTerminalIds,
      setLastInvokedScriptByProjectId,
      setTerminalFocusRequestId,
      setTerminalUiLaunchContext,
      setThreadError,
      storeSetMainSurface,
      terminalMainSurfaceActive,
      writeTerminal,
    ],
  );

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
      if (!activeProject) {
        return AsyncResult.success(undefined);
      }
      const nextId = nextProjectScriptId(
        scriptInput.name,
        activeProject.scripts.map((script) => script.id),
      );
      const nextScript = {
        ...buildProjectScript(nextId, scriptInput),
        ...(isAgentsProjectId(activeProject.id) && activeThreadId
          ? { ownerThreadId: activeThreadId }
          : {}),
      };
      const nextScripts = [
        ...activeProject.scripts.map((script) =>
          script.ownerThreadId === nextScript.ownerThreadId
            ? withoutExclusiveScriptFlags(script, scriptInput)
            : script,
        ),
        nextScript,
      ];

      return persistProjectScripts({
        projectId: activeProject.id,
        projectCwd: activeProject.workspaceRoot,
        previousScripts: activeProject.scripts,
        nextScripts,
        keybinding: scriptInput.keybinding,
        keybindingCommand: commandForProjectScript(nextId),
      });
    },
    [activeProject, activeThreadId, persistProjectScripts],
  );

  const updateProjectScript = useCallback(
    async (
      scriptId: string,
      scriptInput: NewProjectScriptInput,
    ): Promise<AtomCommandResult<void, unknown>> => {
      if (!activeProject) {
        return AsyncResult.success(undefined);
      }
      const existingScript = scriptsForThread(
        activeProject.scripts,
        activeProject.id,
        activeThreadId,
      ).find((script) => script.id === scriptId);
      if (!existingScript) {
        return AsyncResult.failure(Cause.fail(new Error("Script not found.")));
      }

      const updatedScript = {
        ...buildProjectScript(existingScript.id, scriptInput),
        ...(existingScript.ownerThreadId ? { ownerThreadId: existingScript.ownerThreadId } : {}),
      };
      const nextScripts = activeProject.scripts.map((script) =>
        script.id === scriptId
          ? updatedScript
          : script.ownerThreadId === existingScript.ownerThreadId
            ? withoutExclusiveScriptFlags(script, scriptInput)
            : script,
      );

      return persistProjectScripts({
        projectId: activeProject.id,
        projectCwd: activeProject.workspaceRoot,
        previousScripts: activeProject.scripts,
        nextScripts,
        keybinding: scriptInput.keybinding,
        keybindingCommand: commandForProjectScript(scriptId),
      });
    },
    [activeProject, activeThreadId, persistProjectScripts],
  );

  const deleteProjectScript = useCallback(
    async (scriptId: string): Promise<AtomCommandResult<void, unknown>> => {
      if (!activeProject) {
        return AsyncResult.success(undefined);
      }
      if (
        !scriptsForThread(activeProject.scripts, activeProject.id, activeThreadId).some(
          (script) => script.id === scriptId,
        )
      ) {
        return AsyncResult.success(undefined);
      }
      const nextScripts = activeProject.scripts.filter((script) => script.id !== scriptId);
      const deletedName = activeProject.scripts.find((s) => s.id === scriptId)?.name;

      const result = await persistProjectScripts({
        projectId: activeProject.id,
        projectCwd: activeProject.workspaceRoot,
        previousScripts: activeProject.scripts,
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
    [activeProject, activeThreadId, persistProjectScripts],
  );

  useProjectActionReadyNotice({
    environmentId,
    threadKey: routeThreadKey,
    activities: liveThreadActivities,
  });

  const projectActionAgentRequest = useMemo<ProjectActionAgentRequest | undefined>(() => {
    if (!activeThread || !isServerThread) return undefined;
    return {
      chats: [{ threadId: activeThread.id, title: "This chat" }, ...sideChatChildren],
      onAsk: async ({ request, threadId }) => {
        const target = readThreadShells().find(
          (thread) => thread.environmentId === activeThread.environmentId && thread.id === threadId,
        );
        if (!target) return false;
        const text = projectActionRequestMessage(request);
        const sendCtx =
          target.id === activeThread.id ? composerRef.current?.getSendContext() : null;
        const composerSettings =
          sendCtx?.providerAvailable === true
            ? {
                text: formatOutgoingPrompt({
                  provider: sendCtx.selectedProvider,
                  model: sendCtx.selectedModel,
                  models: sendCtx.selectedProviderModels,
                  effort: sendCtx.selectedPromptEffort,
                  text,
                }),
                modelSelection: sendCtx.selectedModelSelection,
                runtimeMode,
                interactionMode,
              }
            : null;
        const outgoingText = composerSettings?.text ?? text;
        const session = target.session;
        const targetProvider = providerStatuses.find(
          (provider) =>
            provider.instanceId ===
            (session?.providerInstanceId ?? target.modelSelection.instanceId),
        );
        const interruption = composerSettings
          ? backgroundInterruptionFor(composerSettings.modelSelection, outgoingText)
          : backgroundSendInterruption({
              hasRunningBackgroundTask: liveBackgroundTasks(target, Date.now()) !== null,
              turnRunning: session?.status === "running" && session.activeTurnId !== null,
              providerDriver: targetProvider?.driver ?? session?.providerName ?? null,
              supportsLiveSteering: targetProvider?.supportsLiveSteering,
            });
        const messageId = MessageId.make(
          interruption ? backgroundHeldMessageId(newMessageId(), interruption) : newMessageId(),
        );
        const result = await startThreadTurn({
          environmentId: activeThread.environmentId,
          input: {
            ...(interruption ? { commandId: CommandId.make(`queue:${messageId}`) } : {}),
            threadId: target.id,
            message: {
              messageId,
              role: "user",
              text: outgoingText,
              attachments: [],
            },
            ...(composerSettings ? { modelSelection: composerSettings.modelSelection } : {}),
            runtimeMode: composerSettings?.runtimeMode ?? target.runtimeMode,
            interactionMode: composerSettings?.interactionMode ?? target.interactionMode,
            createdAt: new Date().toISOString(),
          },
        });
        if (result._tag === "Failure") return false;
        if (target.id !== activeThread.id) {
          toastManager.add(
            stackedThreadToast({
              type: "success",
              title: "Asked the side chat to set up the action",
              description: target.title,
            }),
          );
        }
        return true;
      },
    };
  }, [
    activeThread,
    backgroundInterruptionFor,
    composerRef,
    interactionMode,
    isServerThread,
    providerStatuses,
    runtimeMode,
    sideChatChildren,
    startThreadTurn,
  ]);

  return {
    runProjectScript,
    saveProjectScript,
    updateProjectScript,
    deleteProjectScript,
    projectActionAgentRequest,
  };
}
