import * as NodeOS from "node:os";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import {
  AssetProjectFaviconNotFoundError,
  AssetWorkspaceContextNotFoundError,
  AssetWorkspaceContextResolutionError,
  WS_METHODS,
} from "@t3tools/contracts";

import { ThreadArtifactService } from "../../artifacts/ThreadArtifactService.ts";
import { issueAssetUrl } from "../../assets/AssetAccess.ts";
import {
  activityAuthorizesExternalFilePath,
  activityAuthorizesExternalImagePath,
  expandHostHomePath,
  messageAuthorizesExternalFilePath,
  messageAuthorizesExternalImagePath,
  threadFileMentionTerms,
} from "../../assets/ThreadAssetAuthorization.ts";
import { resolveOwningThreadIdWith } from "../../mcp/owningThread.ts";
import * as ProjectionSnapshotQuery from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { type WorkspaceWsHandlers, type WsRpcSessionContext } from "../shared.ts";
import { type WorkspaceAuthorizer } from "../workspaceAuthorization.ts";

type AssetWorkspaceHandlers = Pick<WorkspaceWsHandlers, typeof WS_METHODS.assetsCreateUrl>;

export const makeAssetWorkspaceHandlers = (
  ctx: WsRpcSessionContext,
  workspaceAuth: WorkspaceAuthorizer,
) =>
  Effect.gen(function* () {
    const { observeRpcEffect } = ctx;
    const { verifyAuthorizedWorkspaceCwd } = workspaceAuth;
    const path = yield* Path.Path;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
    const threadArtifacts = yield* ThreadArtifactService;

    const handlers: AssetWorkspaceHandlers = {
      [WS_METHODS.assetsCreateUrl]: (input) =>
        observeRpcEffect(
          WS_METHODS.assetsCreateUrl,
          Effect.gen(function* () {
            if (
              input.resource._tag === "artifact-revision" ||
              input.resource._tag === "artifact-icon"
            ) {
              const artifactResource = input.resource;
              const owningThreadId = yield* resolveOwningThreadIdWith(
                projectionSnapshotQuery,
                artifactResource.threadId,
              );
              const detail = yield* threadArtifacts
                .get({
                  threadId: owningThreadId,
                  artifactId: artifactResource.artifactId,
                })
                .pipe(
                  Effect.mapError(
                    () =>
                      new AssetWorkspaceContextNotFoundError({
                        resource: artifactResource,
                      }),
                  ),
                );
              if (
                !detail.revisions.some(
                  (revision) => revision.revision === artifactResource.revision,
                )
              ) {
                return yield* new AssetWorkspaceContextNotFoundError({
                  resource: artifactResource,
                });
              }
              return yield* issueAssetUrl({
                resource: { ...artifactResource, threadId: owningThreadId },
              });
            }
            if (input.resource._tag === "thread-file") {
              const homeDirectory = NodeOS.homedir();
              const fileResource = {
                ...input.resource,
                path: expandHostHomePath(input.resource.path, homeDirectory),
              };
              const fileThread = yield* projectionSnapshotQuery
                .getThreadShellById(fileResource.threadId)
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new AssetWorkspaceContextResolutionError({
                        resource: fileResource,
                        cause,
                      }),
                  ),
                );
              if (Option.isNone(fileThread)) {
                return yield* new AssetWorkspaceContextNotFoundError({
                  resource: fileResource,
                });
              }
              const sourceActivityId = fileResource.sourceActivityId;
              if (sourceActivityId && projectionSnapshotQuery.getThreadAssetSource) {
                const { activity } = yield* projectionSnapshotQuery
                  .getThreadAssetSource(fileResource.threadId, { activityId: sourceActivityId })
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new AssetWorkspaceContextResolutionError({
                          resource: fileResource,
                          cause,
                        }),
                    ),
                  );
                if (
                  activity &&
                  activityAuthorizesExternalFilePath(activity, fileResource.path, path)
                ) {
                  return yield* issueAssetUrl({ resource: fileResource, threadNamesFile: true });
                }
              }
              const messages = yield* (
                projectionSnapshotQuery.listThreadAssistantMessagesMentioning?.(
                  fileResource.threadId,
                  threadFileMentionTerms(fileResource.path),
                ) ?? Effect.succeed([])
              ).pipe(
                Effect.mapError(
                  (cause) =>
                    new AssetWorkspaceContextResolutionError({
                      resource: fileResource,
                      cause,
                    }),
                ),
              );
              return yield* issueAssetUrl({
                resource: fileResource,
                threadNamesFile: messages.some((message) =>
                  messageAuthorizesExternalFilePath(message, fileResource.path, homeDirectory),
                ),
              });
            }
            if (input.resource._tag === "project-favicon") {
              const check = yield* verifyAuthorizedWorkspaceCwd(input.resource.cwd);
              if (!check.authorized) {
                return yield* new AssetProjectFaviconNotFoundError({
                  resource: input.resource,
                });
              }
              return yield* issueAssetUrl({ resource: input.resource });
            }
            if (input.resource._tag !== "workspace-file") {
              return yield* issueAssetUrl({ resource: input.resource });
            }
            const workspaceResource = input.resource;
            const thread = yield* projectionSnapshotQuery
              .getThreadShellById(workspaceResource.threadId)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new AssetWorkspaceContextResolutionError({
                      resource: workspaceResource,
                      cause,
                    }),
                ),
              );
            if (Option.isNone(thread)) {
              return yield* new AssetWorkspaceContextNotFoundError({
                resource: workspaceResource,
              });
            }
            const project = yield* projectionSnapshotQuery
              .getProjectShellById(thread.value.projectId)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new AssetWorkspaceContextResolutionError({
                      resource: workspaceResource,
                      cause,
                    }),
                ),
              );
            if (Option.isNone(project)) {
              return yield* new AssetWorkspaceContextNotFoundError({
                resource: workspaceResource,
              });
            }
            const allowExternalExactImage =
              workspaceResource.sourceActivityId || workspaceResource.sourceMessageId
                ? yield* (
                    projectionSnapshotQuery.getThreadAssetSource
                      ? projectionSnapshotQuery.getThreadAssetSource(workspaceResource.threadId, {
                          ...(workspaceResource.sourceActivityId
                            ? { activityId: workspaceResource.sourceActivityId }
                            : {}),
                          ...(workspaceResource.sourceMessageId
                            ? { messageId: workspaceResource.sourceMessageId }
                            : {}),
                        })
                      : projectionSnapshotQuery
                          .getThreadDetailById(workspaceResource.threadId)
                          .pipe(
                            Effect.map((detail) => ({
                              activity: Option.isSome(detail)
                                ? (detail.value.activities.find(
                                    (activity) =>
                                      activity.id === workspaceResource.sourceActivityId,
                                  ) ?? null)
                                : null,
                              message: Option.isSome(detail)
                                ? (detail.value.messages.find(
                                    (message) => message.id === workspaceResource.sourceMessageId,
                                  ) ?? null)
                                : null,
                            })),
                          )
                  ).pipe(
                    Effect.mapError(
                      (cause) =>
                        new AssetWorkspaceContextResolutionError({
                          resource: workspaceResource,
                          cause,
                        }),
                    ),
                    Effect.map((source) => {
                      const sourceActivity = source.activity;
                      if (
                        sourceActivity &&
                        activityAuthorizesExternalImagePath(sourceActivity, workspaceResource.path)
                      ) {
                        return true;
                      }
                      const sourceMessage = source.message;
                      return sourceMessage
                        ? messageAuthorizesExternalImagePath(
                            sourceMessage,
                            workspaceResource.path,
                            NodeOS.homedir(),
                          )
                        : false;
                    }),
                  )
                : false;
            return yield* issueAssetUrl({
              resource: workspaceResource,
              workspaceRoot: thread.value.worktreePath ?? project.value.workspaceRoot,
              allowExternalExactImage,
            });
          }),
          { "rpc.aggregate": "workspace" },
        ),
    };
    return handlers;
  });
