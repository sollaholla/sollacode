import * as NodeCrypto from "node:crypto";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  CommandId,
  EnvironmentHttpApi,
  EventId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";

import {
  projectThreadDetailSnapshot,
  projectThreadHistoryPage,
} from "./ActivityPayloadProjection.ts";
import { orchestrationCommandRequiresTerminalScope } from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { OrchestrationCommandReceiptRepository } from "../persistence/Services/OrchestrationCommandReceipts.ts";
import { VibeStore } from "../persistence/Services/VibeStore.ts";
import { VibeBoards } from "../vibe/VibeBoards.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import { makeBootstrapTurnStartDispatcher } from "../ws/orchestrationBootstrapTurn.ts";
import { makeWorkspaceAuthorizer } from "../ws/workspaceAuthorization.ts";
import { makeOrchestrationCommandLifecycleDispatcher } from "./dispatchCommandWithLifecycle.ts";
import { normalizeDispatchCommand } from "./Normalizer.ts";
import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentInvalidRequest,
  failEnvironmentNotFound,
  requireEnvironmentScope,
} from "../auth/http.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";

export const orchestrationHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "orchestration",
  Effect.fnUntraced(function* (handlers) {
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    const orchestrationEngine = yield* OrchestrationEngineService;
    // Resolve full server runtime lifecycle services when mounted in the full
    // server layer while remaining compatible with lightweight CLI test harnesses.
    const startup = yield* Effect.serviceOption(ServerRuntimeStartup.ServerRuntimeStartup);
    const terminalManager = yield* Effect.serviceOption(TerminalManager.TerminalManager);
    const commandReceipts = yield* Effect.serviceOption(OrchestrationCommandReceiptRepository);
    const vibeStore = yield* Effect.serviceOption(VibeStore);
    const vibeBoards = yield* Effect.serviceOption(VibeBoards);
    const gitWorkflow = yield* Effect.serviceOption(GitWorkflowService.GitWorkflowService);
    const vcsStatusBroadcaster = yield* Effect.serviceOption(
      VcsStatusBroadcaster.VcsStatusBroadcaster,
    );
    const projectSetupScriptRunner = yield* Effect.serviceOption(
      ProjectSetupScriptRunner.ProjectSetupScriptRunner,
    );
    const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
    const path = yield* Effect.serviceOption(Path.Path);
    const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);

    const dispatchBootstrapTurnStart =
      Option.isSome(commandReceipts) &&
      Option.isSome(gitWorkflow) &&
      Option.isSome(vcsStatusBroadcaster) &&
      Option.isSome(projectSetupScriptRunner) &&
      Option.isSome(fileSystem) &&
      Option.isSome(path) &&
      Option.isSome(serverConfig)
        ? makeBootstrapTurnStartDispatcher({
            serverEventId: Effect.sync(() => EventId.make(NodeCrypto.randomUUID())),
            serverCommandId: (tag) =>
              Effect.sync(() => CommandId.make(`server:${tag}:${NodeCrypto.randomUUID()}`)),
            projectionSnapshotQuery,
            orchestrationEngine,
            gitWorkflow: gitWorkflow.value,
            vcsStatusBroadcaster: vcsStatusBroadcaster.value,
            projectSetupScriptRunner: projectSetupScriptRunner.value,
            workspaceAuth: yield* makeWorkspaceAuthorizer.pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem.value),
              Effect.provideService(Path.Path, path.value),
              Effect.provideService(ServerConfig.ServerConfig, serverConfig.value),
              Effect.provideService(ProjectionSnapshotQuery, projectionSnapshotQuery),
            ),
          })
        : undefined;

    const { dispatchNormalizedCommandWithLifecycle } = makeOrchestrationCommandLifecycleDispatcher({
      projectionSnapshotQuery,
      orchestrationEngine,
      ...(Option.isSome(startup) ? { startup: startup.value } : {}),
      ...(Option.isSome(terminalManager) ? { terminalManager: terminalManager.value } : {}),
      ...(Option.isSome(commandReceipts) ? { commandReceipts: commandReceipts.value } : {}),
      ...(Option.isSome(vibeStore) ? { vibeStore: vibeStore.value } : {}),
      ...(Option.isSome(vibeBoards) ? { vibeBoards: vibeBoards.value } : {}),
      ...(dispatchBootstrapTurnStart ? { dispatchBootstrapTurnStart } : {}),
    });

    return handlers
      .handle(
        "snapshot",
        Effect.fn("environment.orchestration.snapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          // Serve the lightweight command read model (thread bodies empty)
          // instead of the fully hydrated snapshot. Hydrating every message
          // and activity payload in the database has OOM-killed servers, and
          // the route's only consumer (the project CLI) reads projects alone —
          // UI clients load the shell and per-thread snapshots instead.
          return yield* projectionSnapshotQuery
            .getCommandReadModel()
            .pipe(
              Effect.catch((cause) =>
                failEnvironmentInternal("orchestration_snapshot_failed", cause),
              ),
            );
        }),
      )
      .handle(
        "shellSnapshot",
        Effect.fn("environment.orchestration.shellSnapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* projectionSnapshotQuery
            .getShellSnapshot()
            .pipe(
              Effect.catch((cause) =>
                failEnvironmentInternal("orchestration_snapshot_failed", cause),
              ),
            );
        }),
      )
      .handle(
        "threadSnapshot",
        Effect.fn("environment.orchestration.threadSnapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const snapshot = yield* projectionSnapshotQuery
            .getThreadDetailSnapshot(args.params.threadId)
            .pipe(
              Effect.catch((cause) =>
                failEnvironmentInternal("orchestration_thread_snapshot_failed", cause),
              ),
            );
          if (Option.isNone(snapshot)) {
            return yield* failEnvironmentNotFound("thread_not_found");
          }
          return projectThreadDetailSnapshot(snapshot.value);
        }),
      )
      .handle(
        "threadHistory",
        Effect.fn("environment.orchestration.threadHistory")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const getThreadHistoryPage = projectionSnapshotQuery.getThreadHistoryPage;
          if (getThreadHistoryPage === undefined) {
            return yield* failEnvironmentInternal(
              "orchestration_thread_snapshot_failed",
              new Error("Thread history paging is unavailable"),
            );
          }
          const page = yield* getThreadHistoryPage(args.params.threadId, args.query).pipe(
            Effect.catch((cause) =>
              failEnvironmentInternal("orchestration_thread_snapshot_failed", cause),
            ),
          );
          if (Option.isNone(page)) {
            return yield* failEnvironmentNotFound("thread_not_found");
          }
          return projectThreadHistoryPage(page.value);
        }),
      )
      .handle(
        "threadActivityContent",
        Effect.fn("environment.orchestration.threadActivityContent")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const getThreadActivityContent = projectionSnapshotQuery.getThreadActivityContent;
          if (getThreadActivityContent === undefined) {
            return yield* failEnvironmentNotFound("activity_content_not_found");
          }
          const content = yield* getThreadActivityContent(
            args.params.threadId,
            args.params.activityId,
          ).pipe(
            Effect.catch((cause) =>
              failEnvironmentInternal("orchestration_thread_snapshot_failed", cause),
            ),
          );
          if (Option.isNone(content)) {
            return yield* failEnvironmentNotFound("activity_content_not_found");
          }
          return content.value;
        }),
      )
      .handle(
        "dispatch",
        Effect.fn("environment.orchestration.dispatch")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          if (orchestrationCommandRequiresTerminalScope(args.payload)) {
            yield* requireEnvironmentScope(AuthTerminalOperateScope);
          }
          const normalizedCommand = yield* normalizeDispatchCommand(args.payload).pipe(
            Effect.catch(() => failEnvironmentInvalidRequest("invalid_command")),
          );
          return yield* dispatchNormalizedCommandWithLifecycle(normalizedCommand).pipe(
            Effect.catch((cause) =>
              failEnvironmentInternal("orchestration_dispatch_failed", cause),
            ),
          );
        }),
      );
  }),
);
