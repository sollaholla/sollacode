import * as NodeOS from "node:os";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { hasGitMetadataSegment, isUncPath } from "@t3tools/shared/fileView";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import {
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  EnvironmentAuthorizationError,
  ExternalLauncherEditorSpawnError,
  FilesystemBrowseError,
  type OrchestrationCommand,
  OrchestrationDispatchCommandError,
  ProjectCheckWorkspaceRootError,
  ProjectCreateDirectoryError,
  ProjectDeleteEntryError,
  ProjectFolderRemovalError,
  ProjectId,
  ProjectListEntriesError,
  ProjectReadFileError,
  ProjectRenameEntryError,
  ProjectSearchContentsError,
  ProjectSearchEntriesError,
  ProjectWriteFileError,
  RunExecutableError,
  WS_METHODS,
} from "@t3tools/contracts";

import {
  activityAuthorizesExternalFilePath,
  expandHostHomePath,
  messageAuthorizesExternalFilePath,
  threadFileMentionTerms,
} from "../../assets/ThreadAssetAuthorization.ts";
import { isPathWithinCanonicalRoot } from "../../fileView.ts";
import * as ProjectionSnapshotQuery from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { createExecutableConfirmations } from "../../process/executableFile.ts";
import * as ExternalLauncher from "../../process/externalLauncher.ts";
import * as ProjectFolderRemoval from "../../project/ProjectFolderRemoval.ts";
import { classifyHostPaths } from "../../workspace/hostPathExistence.ts";
import * as WorkspaceEntries from "../../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../../workspace/WorkspaceFileSystem.ts";
import {
  filesystemBrowseFailureContext,
  projectEntriesFailureContext,
  projectFileFailureContext,
} from "../helpers.ts";
import { type WorkspaceWsHandlers, type WsRpcSessionContext } from "../shared.ts";
import { type WorkspaceAuthorizer } from "../workspaceAuthorization.ts";

type ProjectFilesystemWorkspaceHandlers = Pick<
  WorkspaceWsHandlers,
  | typeof WS_METHODS.projectsSearchEntries
  | typeof WS_METHODS.projectsSearchContents
  | typeof WS_METHODS.projectsCheckWorkspaceRoot
  | typeof WS_METHODS.projectsCheckFolderRemoval
  | typeof WS_METHODS.projectsRemoveWithFolder
  | typeof WS_METHODS.projectsListEntries
  | typeof WS_METHODS.projectsReadFile
  | typeof WS_METHODS.projectsWriteFile
  | typeof WS_METHODS.projectsCreateDirectory
  | typeof WS_METHODS.projectsRenameEntry
  | typeof WS_METHODS.projectsDeleteEntry
  | typeof WS_METHODS.shellOpenInEditor
  | typeof WS_METHODS.shellInspectExecutable
  | typeof WS_METHODS.shellRunExecutable
  | typeof WS_METHODS.filesystemBrowse
  | typeof WS_METHODS.filesystemPathsExist
>;

export const authorizeEditorLaunchTarget = (input: {
  readonly rawTarget: string;
  readonly editor: ExternalLauncher.LaunchEditorInput["editor"];
  readonly platform: NodeJS.Platform;
  readonly workspaceAuth: Pick<
    WorkspaceAuthorizer,
    | "canonicalizePathBestEffort"
    | "isSensitiveHostPath"
    | "loadAuthorizedWorkspaceRoots"
    | "canonicalKeybindingsPath"
    | "canonicalLogsDir"
  >;
}) =>
  Effect.gen(function* () {
    const { rawTarget, editor, platform, workspaceAuth } = input;
    const validated = ExternalLauncher.validateEditorLaunchTarget(rawTarget, platform);
    if (validated === null) {
      return yield* new ExternalLauncherEditorSpawnError({
        editor,
        target: rawTarget,
        command: editor,
        args: [],
        cause: new Error(`Invalid editor target path: ${rawTarget}`),
      });
    }
    if (hasGitMetadataSegment(validated.filePath)) {
      return yield* new ExternalLauncherEditorSpawnError({
        editor,
        target: rawTarget,
        command: editor,
        args: [],
        cause: new Error(`Refused to open repository metadata (.git) in editor: ${rawTarget}`),
      });
    }
    const canonicalTarget = yield* workspaceAuth.canonicalizePathBestEffort(validated.filePath);
    if (isUncPath(canonicalTarget)) {
      return yield* new ExternalLauncherEditorSpawnError({
        editor,
        target: rawTarget,
        command: editor,
        args: [],
        cause: new Error(`Network UNC editor targets are not allowed: ${rawTarget}`),
      });
    }
    if (hasGitMetadataSegment(canonicalTarget)) {
      return yield* new ExternalLauncherEditorSpawnError({
        editor,
        target: rawTarget,
        command: editor,
        args: [],
        cause: new Error(`Refused to open repository metadata (.git) in editor: ${rawTarget}`),
      });
    }
    if (
      canonicalTarget === workspaceAuth.canonicalKeybindingsPath ||
      isPathWithinCanonicalRoot(canonicalTarget, workspaceAuth.canonicalLogsDir)
    ) {
      return canonicalTarget;
    }
    if (workspaceAuth.isSensitiveHostPath(canonicalTarget)) {
      return yield* new ExternalLauncherEditorSpawnError({
        editor,
        target: rawTarget,
        command: editor,
        args: [],
        cause: new Error(`Refused to open sensitive host path in editor: ${rawTarget}`),
      });
    }
    const canonicalRoots = yield* workspaceAuth.loadAuthorizedWorkspaceRoots();
    if (!canonicalRoots.some((root) => isPathWithinCanonicalRoot(canonicalTarget, root))) {
      return yield* new ExternalLauncherEditorSpawnError({
        editor,
        target: rawTarget,
        command: editor,
        args: [],
        cause: new Error(`Editor target is outside registered workspaces: ${rawTarget}`),
      });
    }
    return canonicalTarget;
  });

export const makeProjectFilesystemWorkspaceHandlers = (
  ctx: WsRpcSessionContext,
  workspaceAuth: WorkspaceAuthorizer,
  deps: {
    readonly dispatchNormalizedCommand: (
      command: OrchestrationCommand,
    ) => Effect.Effect<{ readonly sequence: number }, OrchestrationDispatchCommandError>;
  },
) =>
  Effect.gen(function* () {
    const { observeRpcEffect, serverCommandId } = ctx;
    const { isSensitiveHostPath, loadAuthorizedWorkspaceRoots, verifyAuthorizedWorkspaceCwd } =
      workspaceAuth;
    const { dispatchNormalizedCommand } = deps;
    const path = yield* Path.Path;
    const platform = yield* HostProcessPlatform;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
    const externalLauncher = yield* ExternalLauncher.ExternalLauncher;
    const executableConfirmations = createExecutableConfirmations(platform, () =>
      performance.now(),
    );
    const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
    const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
    const projectFolderRemoval = yield* ProjectFolderRemoval.ProjectFolderRemoval;

    const checkFolderRemoval = (projectId: ProjectId, measureSize: boolean) =>
      Effect.gen(function* () {
        const toRemovalError = (cause: { readonly message: string }) =>
          new ProjectFolderRemovalError({ detail: cause.message });
        const snapshot = yield* projectionSnapshotQuery
          .getShellSnapshot()
          .pipe(Effect.mapError(toRemovalError));
        const project = snapshot.projects.find((candidate) => candidate.id === projectId);
        if (project === undefined) {
          return yield* new ProjectFolderRemovalError({
            detail: `Unknown project: ${projectId}`,
          });
        }
        const check = yield* projectFolderRemoval.check({
          project,
          otherProjects: snapshot.projects.filter((candidate) => candidate.id !== projectId),
          measureSize,
        });
        return { check };
      });

    const authorizeEditorTarget = (
      rawTarget: string,
      editor: ExternalLauncher.LaunchEditorInput["editor"],
    ) => authorizeEditorLaunchTarget({ rawTarget, editor, platform, workspaceAuth });

    const handlers: ProjectFilesystemWorkspaceHandlers = {
      [WS_METHODS.projectsSearchEntries]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsSearchEntries,
          Effect.gen(function* () {
            const check = yield* verifyAuthorizedWorkspaceCwd(input.cwd);
            if (!check.authorized) {
              return yield* new ProjectSearchEntriesError({
                cwd: input.cwd,
                queryLength: input.query.length,
                limit: input.limit,
                failure: "workspace_root_not_found",
                normalizedCwd: check.canonicalCwd,
                detail: "workspace_cwd_not_authorized",
              });
            }
            return yield* workspaceEntries.search(input).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectSearchEntriesError({
                    cwd: input.cwd,
                    queryLength: input.query.length,
                    limit: input.limit,
                    ...projectEntriesFailureContext(cause),
                    cause,
                  }),
              ),
            );
          }),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.projectsSearchContents]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsSearchContents,
          Effect.gen(function* () {
            const check = yield* verifyAuthorizedWorkspaceCwd(input.cwd);
            if (!check.authorized) {
              return yield* new ProjectSearchContentsError({
                cwd: input.cwd,
                queryLength: input.query.length,
                limit: input.limit,
                failure: "workspace_root_not_found",
                normalizedCwd: check.canonicalCwd,
                detail: "workspace_cwd_not_authorized",
              });
            }
            return yield* workspaceEntries.searchContents(input).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectSearchContentsError({
                    cwd: input.cwd,
                    queryLength: input.query.length,
                    limit: input.limit,
                    ...projectEntriesFailureContext(cause),
                    cause,
                  }),
              ),
            );
          }),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.projectsCheckWorkspaceRoot]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsCheckWorkspaceRoot,
          Effect.gen(function* () {
            const project = yield* projectionSnapshotQuery
              .getProjectShellById(input.projectId)
              .pipe(
                Effect.mapError(
                  (cause) => new ProjectCheckWorkspaceRootError({ detail: cause.message }),
                ),
              );
            if (Option.isNone(project)) {
              return yield* new ProjectCheckWorkspaceRootError({
                detail: `Unknown project: ${input.projectId}`,
              });
            }
            const exists = yield* workspaceEntries
              .rootExists(project.value.workspaceRoot)
              .pipe(
                Effect.mapError(
                  (cause) => new ProjectCheckWorkspaceRootError({ detail: cause.message }),
                ),
              );
            return { workspaceRoot: project.value.workspaceRoot, exists };
          }),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.projectsCheckFolderRemoval]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsCheckFolderRemoval,
          checkFolderRemoval(input.projectId, true).pipe(Effect.map(({ check }) => check)),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.projectsRemoveWithFolder]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsRemoveWithFolder,
          Effect.gen(function* () {
            const { check } = yield* checkFolderRemoval(input.projectId, false);
            // Checked again here: a client's earlier answer proves nothing.
            if (!check.removable) {
              return yield* new ProjectFolderRemovalError({
                detail: check.reason ?? "This folder can't be moved.",
              });
            }
            // The project goes first, so its chats stop using the folder.
            yield* serverCommandId("project-remove-with-folder").pipe(
              Effect.flatMap((commandId) =>
                dispatchNormalizedCommand({
                  type: "project.delete",
                  commandId,
                  projectId: input.projectId,
                  force: true,
                }),
              ),
              Effect.mapError((cause) => new ProjectFolderRemovalError({ detail: cause.message })),
            );
            return yield* projectFolderRemoval.moveToTrash(check.workspaceRoot);
          }),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.projectsListEntries]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsListEntries,
          Effect.gen(function* () {
            const check = yield* verifyAuthorizedWorkspaceCwd(input.cwd);
            if (!check.authorized) {
              return yield* new ProjectListEntriesError({
                ...input,
                failure: "workspace_root_not_found",
                normalizedCwd: check.canonicalCwd,
                detail: "workspace_cwd_not_authorized",
              });
            }
            return yield* workspaceEntries.list(input).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectListEntriesError({
                    ...input,
                    ...projectEntriesFailureContext(cause),
                    cause,
                  }),
              ),
            );
          }),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.projectsReadFile]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsReadFile,
          Effect.gen(function* () {
            const check = yield* verifyAuthorizedWorkspaceCwd(input.cwd);
            if (!check.authorized) {
              return yield* new ProjectReadFileError({
                ...input,
                failure: "workspace_path_outside_root",
                resolvedPath: check.canonicalCwd,
              });
            }
            return yield* workspaceFileSystem.readFile(input).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectReadFileError({
                    ...input,
                    ...projectFileFailureContext(cause),
                    cause,
                  }),
              ),
            );
          }),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.projectsWriteFile]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsWriteFile,
          Effect.gen(function* () {
            const check = yield* verifyAuthorizedWorkspaceCwd(input.cwd);
            if (!check.authorized) {
              return yield* new ProjectWriteFileError({
                cwd: input.cwd,
                relativePath: input.relativePath,
                failure: "workspace_path_outside_root",
                resolvedPath: check.canonicalCwd,
              });
            }
            return yield* workspaceFileSystem.writeFile(input).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectWriteFileError({
                    cwd: input.cwd,
                    relativePath: input.relativePath,
                    ...projectFileFailureContext(cause),
                    cause,
                  }),
              ),
            );
          }),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.projectsCreateDirectory]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsCreateDirectory,
          Effect.gen(function* () {
            const check = yield* verifyAuthorizedWorkspaceCwd(input.cwd);
            if (!check.authorized) {
              return yield* new ProjectCreateDirectoryError({
                cwd: input.cwd,
                relativePath: input.relativePath,
                failure: "workspace_path_outside_root",
                resolvedPath: check.canonicalCwd,
              });
            }
            return yield* workspaceFileSystem.createDirectory(input).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectCreateDirectoryError({
                    cwd: input.cwd,
                    relativePath: input.relativePath,
                    ...projectFileFailureContext(cause),
                    cause,
                  }),
              ),
            );
          }),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.projectsRenameEntry]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsRenameEntry,
          Effect.gen(function* () {
            const check = yield* verifyAuthorizedWorkspaceCwd(input.cwd);
            if (!check.authorized) {
              return yield* new ProjectRenameEntryError({
                cwd: input.cwd,
                relativePath: input.fromRelativePath,
                fromRelativePath: input.fromRelativePath,
                toRelativePath: input.toRelativePath,
                failure: "workspace_path_outside_root",
                resolvedPath: check.canonicalCwd,
              });
            }
            return yield* workspaceFileSystem.renameEntry(input).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectRenameEntryError({
                    cwd: input.cwd,
                    relativePath:
                      "relativePath" in cause && typeof cause.relativePath === "string"
                        ? cause.relativePath
                        : input.fromRelativePath,
                    fromRelativePath: input.fromRelativePath,
                    toRelativePath: input.toRelativePath,
                    ...projectFileFailureContext(cause),
                    cause,
                  }),
              ),
            );
          }),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.projectsDeleteEntry]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsDeleteEntry,
          Effect.gen(function* () {
            const check = yield* verifyAuthorizedWorkspaceCwd(input.cwd);
            if (!check.authorized) {
              return yield* new ProjectDeleteEntryError({
                cwd: input.cwd,
                relativePath: input.relativePath,
                failure: "workspace_path_outside_root",
                resolvedPath: check.canonicalCwd,
              });
            }
            return yield* workspaceFileSystem.deleteEntry(input).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectDeleteEntryError({
                    cwd: input.cwd,
                    relativePath: input.relativePath,
                    ...projectFileFailureContext(cause),
                    cause,
                  }),
              ),
            );
          }),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.shellOpenInEditor]: (input) =>
        observeRpcEffect(
          WS_METHODS.shellOpenInEditor,
          authorizeEditorTarget(input.cwd, input.editor).pipe(
            Effect.flatMap((canonicalTarget) =>
              externalLauncher.launchEditor(
                input.editor === "file-manager" ? { ...input, cwd: canonicalTarget } : input,
              ),
            ),
          ),
          {
            "rpc.aggregate": "workspace",
          },
        ),
      [WS_METHODS.shellInspectExecutable]: ({ path: targetPath, threadId, sourceActivityId }) =>
        observeRpcEffect(
          WS_METHODS.shellInspectExecutable,
          Effect.gen(function* () {
            const homeDirectory = NodeOS.homedir();
            const expanded = expandHostHomePath(targetPath, homeDirectory);
            const check = yield* verifyAuthorizedWorkspaceCwd(expanded);
            if (!check.authorized) {
              const safeExternalPath =
                !isUncPath(expanded) &&
                !isUncPath(check.canonicalCwd) &&
                !hasGitMetadataSegment(expanded) &&
                !hasGitMetadataSegment(check.canonicalCwd) &&
                !isSensitiveHostPath(check.canonicalCwd);
              let authorizedByThread = false;
              if (safeExternalPath) {
                const terms = [
                  ...new Set([
                    ...threadFileMentionTerms(expanded),
                    ...threadFileMentionTerms(check.canonicalCwd),
                  ]),
                ];
                if (threadId !== undefined) {
                  if (sourceActivityId && projectionSnapshotQuery.getThreadAssetSource) {
                    const { activity } = yield* projectionSnapshotQuery
                      .getThreadAssetSource(threadId, { activityId: sourceActivityId })
                      .pipe(
                        Effect.catchDefect(() => Effect.succeed({ activity: null })),
                        Effect.orElseSucceed(() => ({ activity: null })),
                      );
                    if (
                      activity &&
                      (activityAuthorizesExternalFilePath(activity, expanded, path) ||
                        activityAuthorizesExternalFilePath(activity, check.canonicalCwd, path))
                    ) {
                      authorizedByThread = true;
                    }
                  }
                  if (!authorizedByThread) {
                    const messages = yield* (
                      projectionSnapshotQuery.listThreadAssistantMessagesMentioning?.(
                        threadId,
                        terms,
                      ) ?? Effect.succeed([])
                    ).pipe(
                      Effect.catchDefect(() => Effect.succeed([])),
                      Effect.orElseSucceed(() => []),
                    );
                    authorizedByThread = messages.some(
                      (message) =>
                        messageAuthorizesExternalFilePath(message, expanded, homeDirectory) ||
                        messageAuthorizesExternalFilePath(
                          message,
                          check.canonicalCwd,
                          homeDirectory,
                        ),
                    );
                  }
                } else {
                  const messages = yield* (
                    projectionSnapshotQuery.listAnyAssistantMessagesMentioning?.(terms) ??
                    Effect.succeed([])
                  ).pipe(
                    Effect.catchDefect(() => Effect.succeed([])),
                    Effect.orElseSucceed(() => []),
                  );
                  authorizedByThread = messages.some(
                    (message) =>
                      messageAuthorizesExternalFilePath(message, expanded, homeDirectory) ||
                      messageAuthorizesExternalFilePath(message, check.canonicalCwd, homeDirectory),
                  );
                }
                if (!authorizedByThread) {
                  const activities = yield* (
                    projectionSnapshotQuery.listAnyFileToolActivitiesMentioning?.(terms) ??
                    Effect.succeed([])
                  ).pipe(
                    Effect.catchDefect(() => Effect.succeed([])),
                    Effect.orElseSucceed(() => []),
                  );
                  authorizedByThread = activities.some(
                    (activity) =>
                      activityAuthorizesExternalFilePath(activity, expanded, path) ||
                      activityAuthorizesExternalFilePath(activity, check.canonicalCwd, path),
                  );
                }
              }
              if (!authorizedByThread) {
                return yield* new EnvironmentAuthorizationError({
                  message: "Executable inspection is restricted to authorized workspaces.",
                  requiredScope: AuthOrchestrationReadScope,
                });
              }
            }
            return yield* Effect.promise(() => executableConfirmations.inspect(check.canonicalCwd));
          }),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.shellRunExecutable]: ({ confirmationId, fileName }) =>
        observeRpcEffect(
          WS_METHODS.shellRunExecutable,
          Effect.tryPromise({
            try: () => executableConfirmations.run(confirmationId, fileName),
            catch: (cause) =>
              new RunExecutableError({
                message:
                  cause instanceof Error ? cause.message : "The host could not launch the file.",
              }),
          }),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.filesystemBrowse]: (input) =>
        observeRpcEffect(
          WS_METHODS.filesystemBrowse,
          Effect.gen(function* () {
            const canBrowseHost = ctx.currentSession.scopes.includes(AuthTerminalOperateScope);
            const allowedRoots = canBrowseHost ? undefined : yield* loadAuthorizedWorkspaceRoots();
            return yield* workspaceEntries.browse(
              input,
              allowedRoots !== undefined ? { allowedRoots } : undefined,
            );
          }).pipe(
            Effect.mapError(
              (cause) =>
                new FilesystemBrowseError({
                  ...input,
                  ...filesystemBrowseFailureContext(cause),
                  cause,
                }),
            ),
          ),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.filesystemPathsExist]: (input) =>
        observeRpcEffect(
          WS_METHODS.filesystemPathsExist,
          Effect.gen(function* () {
            const canProbeHost = ctx.currentSession.scopes.includes(AuthTerminalOperateScope);
            const allowedRoots = canProbeHost ? undefined : yield* loadAuthorizedWorkspaceRoots();
            const entries = yield* classifyHostPaths(
              input.paths,
              allowedRoots !== undefined ? { allowedRoots } : undefined,
            );
            return { entries };
          }),
          { "rpc.aggregate": "workspace" },
        ),
    };
    return handlers;
  });
