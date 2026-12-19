import * as NodeOS from "node:os";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  ProjectStorageError,
  type ProjectStorageInput,
  HostRepairStartError,
  MessageId,
  type OrchestrationCommand,
  OrchestrationDispatchCommandError,
  ProjectId,
  StorageCleanupStartError,
  type StorageCleanupAskChatsInput,
  type StorageCleanupStartInput,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";

import * as AppUpdateService from "../../appUpdate/AppUpdateService.ts";
import * as ServerConfig from "../../config.ts";
import * as ProcessDiagnostics from "../../diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "../../diagnostics/ProcessResourceMonitor.ts";
import * as TraceDiagnostics from "../../diagnostics/TraceDiagnostics.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { buildHostRepairPrompt, hostRepairWorkspaceName } from "../../hostRepair.ts";
import * as HostVitalsMonitor from "../../hostVitals/HostVitalsMonitor.ts";
import { normalizeDispatchCommand } from "../../orchestration/Normalizer.ts";
import * as OrchestrationEngine from "../../orchestration/Services/OrchestrationEngine.ts";
import * as ProjectionSnapshotQuery from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { makeChatHistoryCleanup } from "../../persistence/ChatHistoryCleanup.ts";
import * as DatabaseCompaction from "../../persistence/DatabaseCompaction.ts";
import { getSharedUsageLedger } from "../../provider/sharedUsageLedger.ts";
import * as ResourceTelemetry from "../../resourceTelemetry/ResourceTelemetry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  projectStorageCleanupCommand,
  projectStorageCleanupRecipients,
  STORAGE_CLEANUP_PROJECT_TITLE,
  STORAGE_CLEANUP_PROMPT,
  STORAGE_CLEANUP_THREAD_TITLE,
} from "../../storageCleanup.ts";
import { createProjectStorage } from "../../project/ProjectStorage.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import { nowIso } from "../helpers.ts";
import { type ServerWsHandlers, type WsRpcSessionContext } from "../shared.ts";

const isStorageError = Schema.is(ProjectStorageError);

type MaintenanceServerHandlers = Pick<
  ServerWsHandlers,
  | typeof WS_METHODS.serverGetTraceDiagnostics
  | typeof WS_METHODS.serverGetSharedUsage
  | typeof WS_METHODS.serverResetSharedUsage
  | typeof WS_METHODS.serverGetProcessDiagnostics
  | typeof WS_METHODS.serverGetProcessResourceHistory
  | typeof WS_METHODS.serverGetResourceTelemetryHistory
  | typeof WS_METHODS.serverRetryResourceTelemetry
  | typeof WS_METHODS.serverStartStorageCleanup
  | typeof WS_METHODS.serverAskChatsToCleanStorage
  | typeof WS_METHODS.serverProjectStorage
  | typeof WS_METHODS.serverGetDatabaseStorage
  | typeof WS_METHODS.serverPreviewChatHistoryCleanup
  | typeof WS_METHODS.serverDeleteChatHistory
  | typeof WS_METHODS.serverScheduleDatabaseCompaction
  | typeof WS_METHODS.serverCancelDatabaseCompaction
  | typeof WS_METHODS.serverReclaimDatabaseSpace
  | typeof WS_METHODS.serverStartHostRepair
  | typeof WS_METHODS.serverSignalProcess
  | typeof WS_METHODS.subscribeHostVitals
  | typeof WS_METHODS.subscribeAppUpdate
  | typeof WS_METHODS.appUpdateCommand
  | typeof WS_METHODS.subscribeResourceTelemetry
>;

export const makeMaintenanceServerHandlers = (
  ctx: WsRpcSessionContext,
  deps: {
    readonly dispatchNormalizedCommand: (
      command: OrchestrationCommand,
    ) => Effect.Effect<{ readonly sequence: number }, OrchestrationDispatchCommandError>;
  },
) =>
  Effect.gen(function* () {
    const { observeRpcEffect, observeRpcStream, randomUUID, serverCommandId } = ctx;
    const { dispatchNormalizedCommand } = deps;
    const path = yield* Path.Path;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
    const orchestrationEngine = yield* OrchestrationEngine.OrchestrationEngineService;
    const config = yield* ServerConfig.ServerConfig;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    const processDiagnostics = yield* ProcessDiagnostics.ProcessDiagnostics;
    const processResourceMonitor = yield* ProcessResourceMonitor.ProcessResourceMonitor;
    const resourceTelemetry = yield* ResourceTelemetry.ResourceTelemetry;
    const hostVitals = yield* HostVitalsMonitor.HostVitalsMonitor;
    const appUpdate = yield* AppUpdateService.AppUpdateService;
    const databaseStorage = yield* DatabaseCompaction.DatabaseStorage;
    const chatHistoryCleanup = yield* makeChatHistoryCleanup(orchestrationEngine.dispatch);

    const storage = createProjectStorage();
    const runStorageCheck = Effect.runPromiseWith(yield* Effect.context<never>());
    const projectStorage = Effect.fn("Ws.projectStorage")(
      function* (input: ProjectStorageInput) {
        const project = yield* projectionSnapshotQuery.getProjectShellById(input.projectId);
        if (Option.isNone(project))
          return yield* new ProjectStorageError({ detail: "Project unavailable." });
        const root = project.value.workspaceRoot;
        const overlaps = (a: string, b: string) => {
          const relative = path.relative(a, b);
          return (
            !relative ||
            (relative !== ".." &&
              !relative.startsWith(".." + path.sep) &&
              !path.isAbsolute(relative))
          );
        };
        if (
          overlaps(config.stateDir, root) ||
          (input.request.action === "inspect" &&
            overlaps(config.stateDir, path.resolve(root, input.request.path)))
        ) {
          return yield* new ProjectStorageError({
            detail: "The environment’s live data is protected.",
          });
        }
        const idle = projectionSnapshotQuery
          .getShellSnapshot()
          .pipe(
            Effect.map(
              (snapshot) =>
                snapshot.projects.some(
                  (other) => other.id === input.projectId && other.workspaceRoot === root,
                ) &&
                !overlaps(root, NodeOS.homedir()) &&
                !overlaps(root, config.baseDir) &&
                !snapshot.threads.some(
                  (thread) =>
                    thread.projectId === input.projectId &&
                    (thread.session?.status === "running" ||
                      thread.session?.activeTurnId ||
                      thread.latestTurn?.state === "running"),
                ) &&
                !snapshot.projects.some(
                  (other) =>
                    other.id !== input.projectId &&
                    (overlaps(root, other.workspaceRoot) || overlaps(other.workspaceRoot, root)),
                ),
            ),
          );
        if (
          (input.request.action === "review" || input.request.action === "delete") &&
          !(yield* idle)
        ) {
          return yield* new ProjectStorageError({
            detail: "This workspace is protected, shared or busy. Cleanup is paused.",
          });
        }
        return yield* Effect.tryPromise({
          try: (signal) => storage(root, input, () => runStorageCheck(idle, { signal })),
          catch: (cause) =>
            isStorageError(cause)
              ? cause
              : new ProjectStorageError({
                  detail: "Path unavailable or changed. Refresh the folder.",
                }),
        });
      },
      Effect.mapError((error) => new ProjectStorageError({ detail: error.message })),
    );

    const startStorageCleanup = Effect.fn("Ws.startStorageCleanup")(
      function* (input: StorageCleanupStartInput) {
        // Resolve the directory and provider on THIS host. Client project lists may
        // contain moved folders or belong to entirely different machines.
        const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
        const workspaceRoot = yield* workspacePaths.normalizeWorkspaceRoot(
          path.join(config.baseDir, "maintenance", "storage-cleanup"),
          { createIfMissing: true },
        );
        const modelSelection = ServerSettings.resolveUtilityAiModelSelection(
          yield* serverSettings.getSettings,
        );
        const createdAt = yield* nowIso;
        const findProject = projectionSnapshotQuery.getActiveProjectByWorkspaceRoot(workspaceRoot);
        const project = yield* findProject;
        let projectId = Option.isSome(project)
          ? project.value.id
          : ProjectId.make(yield* randomUUID);
        if (Option.isNone(project)) {
          const created = yield* dispatchNormalizedCommand({
            type: "project.create",
            commandId: yield* serverCommandId("storage-cleanup-project-create"),
            projectId,
            title: STORAGE_CLEANUP_PROJECT_TITLE,
            workspaceRoot,
            defaultModelSelection: modelSelection,
            createdAt,
          }).pipe(Effect.result);
          if (Result.isFailure(created)) {
            // Another device may have created the same workspace concurrently.
            // Recover only if that project now exists; propagate every other error.
            const concurrentProject = yield* findProject;
            if (Option.isNone(concurrentProject)) return yield* created.failure;
            projectId = concurrentProject.value.id;
          }
        }
        const existingThread = yield* projectionSnapshotQuery.getThreadShellById(input.threadId);
        if (Option.isSome(existingThread) && existingThread.value.projectId !== projectId) {
          return yield* new StorageCleanupStartError({
            detail: "The requested thread belongs to another project.",
          });
        }
        yield* dispatchNormalizedCommand({
          type: "thread.turn.start",
          commandId: input.commandId,
          threadId: input.threadId,
          message: {
            messageId: input.messageId,
            role: "user",
            text: STORAGE_CLEANUP_PROMPT,
            attachments: [],
          },
          modelSelection,
          runtimeMode: "auto",
          interactionMode: "default",
          createdAt,
          bootstrap: {
            createThread: {
              projectId,
              title: STORAGE_CLEANUP_THREAD_TITLE,
              modelSelection,
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdAt,
            },
          },
        });
        return { projectId, threadId: input.threadId };
      },
      Effect.mapError(
        (error) =>
          new StorageCleanupStartError({
            detail: error.message,
          }),
      ),
    );

    const askChatsToCleanStorage = Effect.fn("Ws.askChatsToCleanStorage")(
      function* (input: StorageCleanupAskChatsInput) {
        const snapshot = yield* projectionSnapshotQuery.getShellSnapshot();
        const createdAt = yield* nowIso;
        const { eligible, skipped } = projectStorageCleanupRecipients(snapshot, createdAt);
        let requested = 0;
        for (const thread of eligible) {
          const result = yield* dispatchNormalizedCommand(
            projectStorageCleanupCommand(input.commandId, thread, createdAt),
          ).pipe(Effect.result);
          if (Result.isSuccess(result)) requested++;
        }
        return { requested, skipped, failed: eligible.length - requested };
      },
      Effect.mapError((error) => new StorageCleanupStartError({ detail: error.message })),
    );

    const startHostRepair = Effect.fn("Ws.startHostRepair")(
      function* (input: { readonly sourceThreadId: ThreadId }) {
        const sourceThread = yield* projectionSnapshotQuery
          .getThreadShellById(input.sourceThreadId)
          .pipe(Effect.map(Option.getOrUndefined));
        if (!sourceThread) {
          return yield* new HostRepairStartError({
            detail: `Source thread ${input.sourceThreadId} no longer exists.`,
          });
        }

        const utilityModelSelection = ServerSettings.resolveUtilityAiModelSelection(
          yield* serverSettings.getSettings.pipe(
            Effect.mapError(
              (error) =>
                new HostRepairStartError({
                  detail: `Could not resolve the Utility AI model: ${error.message}`,
                }),
            ),
          ),
        );

        const descriptor = yield* serverEnvironment.getDescriptor;
        const projectTitle = hostRepairWorkspaceName(NodeOS.hostname());
        const workspaceRoot = path.join(NodeOS.homedir(), projectTitle);
        const existingProject = yield* projectionSnapshotQuery
          .getActiveProjectByWorkspaceRoot(workspaceRoot)
          .pipe(Effect.map(Option.getOrUndefined));
        const reusedProject = existingProject !== undefined;
        const projectId = existingProject?.id ?? ProjectId.make(yield* randomUUID);
        const createdAt = yield* nowIso;

        if (!existingProject) {
          const createProject = yield* normalizeDispatchCommand({
            type: "project.create",
            commandId: yield* serverCommandId("host-repair-project-create"),
            projectId,
            title: projectTitle,
            workspaceRoot,
            createWorkspaceRootIfMissing: true,
            defaultModelSelection: utilityModelSelection,
            createdAt,
          });
          yield* dispatchNormalizedCommand(createProject);
        }

        const existingThreadId = yield* projectionSnapshotQuery
          .getFirstActiveThreadIdByProjectId(projectId)
          .pipe(Effect.map(Option.getOrUndefined));
        const reusedThread = existingThreadId !== undefined;
        const threadId = existingThreadId ?? ThreadId.make(yield* randomUUID);

        if (!existingThreadId) {
          const createThread = yield* normalizeDispatchCommand({
            type: "thread.create",
            commandId: yield* serverCommandId("host-repair-thread-create"),
            threadId,
            projectId,
            title: "Fix storage and orphaned workers",
            modelSelection: utilityModelSelection,
            runtimeMode: "approval-required",
            interactionMode: "agent",
            branch: null,
            worktreePath: null,
            createdAt,
          });
          yield* dispatchNormalizedCommand(createThread);
        }

        const startTurn = yield* normalizeDispatchCommand({
          type: "thread.turn.start",
          commandId: yield* serverCommandId("host-repair-turn-start"),
          threadId,
          message: {
            messageId: MessageId.make(yield* randomUUID),
            role: "user",
            text: buildHostRepairPrompt({
              environmentLabel: descriptor.label,
              platform: `${descriptor.platform.os}/${descriptor.platform.arch}`,
              triggeringError: sourceThread.session?.lastError ?? null,
            }),
            attachments: [],
          },
          modelSelection: utilityModelSelection,
          runtimeMode: "approval-required",
          interactionMode: "agent",
          createdAt,
        });
        yield* dispatchNormalizedCommand(startTurn);

        return {
          projectId,
          threadId,
          projectTitle,
          workspaceRoot,
          reusedProject,
          reusedThread,
        };
      },
      Effect.catchCause((cause) =>
        Effect.fail(
          new HostRepairStartError({
            detail: Cause.pretty(cause).split("\n")[0] || "Host repair could not be started.",
            cause: Cause.squash(cause),
          }),
        ),
      ),
    );

    const handlers: MaintenanceServerHandlers = {
      [WS_METHODS.serverGetTraceDiagnostics]: (_input) =>
        observeRpcEffect(
          WS_METHODS.serverGetTraceDiagnostics,
          TraceDiagnostics.readTraceDiagnostics({
            traceFilePath: config.serverTracePath,
            maxFiles: config.traceMaxFiles,
          }),
          {
            "rpc.aggregate": "server",
          },
        ),
      [WS_METHODS.serverGetSharedUsage]: (_input) =>
        observeRpcEffect(
          WS_METHODS.serverGetSharedUsage,
          Effect.sync(() => getSharedUsageLedger().snapshot()),
          {
            "rpc.aggregate": "server",
          },
        ),
      [WS_METHODS.serverResetSharedUsage]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverResetSharedUsage,
          Effect.sync(() => {
            const ledger = getSharedUsageLedger();
            ledger.reset(input.instanceId);
            return ledger.snapshot();
          }),
          {
            "rpc.aggregate": "server",
          },
        ),
      [WS_METHODS.serverGetProcessDiagnostics]: (_input) =>
        observeRpcEffect(WS_METHODS.serverGetProcessDiagnostics, processDiagnostics.read, {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.serverGetProcessResourceHistory]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverGetProcessResourceHistory,
          processResourceMonitor.readHistory(input),
          {
            "rpc.aggregate": "server",
          },
        ),
      [WS_METHODS.serverGetResourceTelemetryHistory]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverGetResourceTelemetryHistory,
          resourceTelemetry.readHistory(input),
          {
            "rpc.aggregate": "server",
          },
        ),
      [WS_METHODS.serverRetryResourceTelemetry]: (_input) =>
        observeRpcEffect(WS_METHODS.serverRetryResourceTelemetry, resourceTelemetry.retry, {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.serverStartStorageCleanup]: (input) =>
        observeRpcEffect(WS_METHODS.serverStartStorageCleanup, startStorageCleanup(input), {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.serverAskChatsToCleanStorage]: (input) =>
        observeRpcEffect(WS_METHODS.serverAskChatsToCleanStorage, askChatsToCleanStorage(input), {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.serverProjectStorage]: (input) =>
        observeRpcEffect(WS_METHODS.serverProjectStorage, projectStorage(input), {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.serverGetDatabaseStorage]: (_input) =>
        observeRpcEffect(WS_METHODS.serverGetDatabaseStorage, databaseStorage.status, {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.serverPreviewChatHistoryCleanup]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverPreviewChatHistoryCleanup,
          chatHistoryCleanup.preview(input.days),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverDeleteChatHistory]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverDeleteChatHistory,
          chatHistoryCleanup.remove(input.previewId),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverScheduleDatabaseCompaction]: (_input) =>
        observeRpcEffect(WS_METHODS.serverScheduleDatabaseCompaction, databaseStorage.schedule, {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.serverCancelDatabaseCompaction]: (_input) =>
        observeRpcEffect(WS_METHODS.serverCancelDatabaseCompaction, databaseStorage.cancel, {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.serverReclaimDatabaseSpace]: (_input) =>
        observeRpcEffect(WS_METHODS.serverReclaimDatabaseSpace, databaseStorage.reclaim, {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.serverStartHostRepair]: (input) =>
        observeRpcEffect(WS_METHODS.serverStartHostRepair, startHostRepair(input), {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.serverSignalProcess]: (input) =>
        observeRpcEffect(WS_METHODS.serverSignalProcess, processDiagnostics.signal(input), {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.subscribeHostVitals]: (_input) =>
        observeRpcStream(WS_METHODS.subscribeHostVitals, hostVitals.stream, {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.subscribeAppUpdate]: (_input) =>
        observeRpcStream(WS_METHODS.subscribeAppUpdate, appUpdate.stream, {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.appUpdateCommand]: (input) =>
        observeRpcEffect(WS_METHODS.appUpdateCommand, appUpdate.command(input), {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.subscribeResourceTelemetry]: (_input) =>
        observeRpcStream(
          WS_METHODS.subscribeResourceTelemetry,
          Stream.unwrap(
            Effect.map(resourceTelemetry.subscribe, ({ latest, changes }) =>
              Stream.concat(Stream.make(latest), changes),
            ),
          ),
          { "rpc.aggregate": "server" },
        ),
    };
    return handlers;
  });
