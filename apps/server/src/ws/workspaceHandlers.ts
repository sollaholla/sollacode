import * as NodeOS from "node:os";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { createExecutableConfirmations } from "../process/executableFile.ts";
import * as Stream from "effect/Stream";
import {
  AuthOrchestrationReadScope,
  CodeIdeError,
  EnvironmentAuthorizationError,
  GitCommandError,
  SourceControlRepositoryError,
  VcsRepositoryDetectionError,
  type OrchestrationCommand,
  type GitActionProgressEvent,
  type GitManagerServiceError,
  ExternalLauncherEditorSpawnError,
  OrchestrationDispatchCommandError,
  MessageId,
  ProjectId,
  ProjectCheckWorkspaceRootError,
  ProjectCreateDirectoryError,
  ProjectDeleteEntryError,
  ProjectFolderRemovalError,
  ProjectListEntriesError,
  ProjectReadFileError,
  ProjectRenameEntryError,
  ProjectSearchContentsError,
  ProjectSearchEntriesError,
  ProjectWriteFileError,
  FilesystemBrowseError,
  AssetProjectFaviconNotFoundError,
  AssetWorkspaceContextNotFoundError,
  AssetWorkspaceContextResolutionError,
  ThreadArtifactNotFoundError,
  ThreadArtifactStorageError,
  RpcClientId,
  RunExecutableError,
  type TerminalAttachStreamItem,
  WS_METHODS,
} from "@t3tools/contracts";
import * as ServerConfig from "../config.ts";
import { isPathWithinCanonicalRoot } from "../fileView.ts";
import { makeWorkspaceAuthorizer } from "./workspaceAuthorization.ts";
import {
  activityAuthorizesExternalFilePath,
  activityAuthorizesExternalImagePath,
  expandHostHomePath,
  messageAuthorizesExternalFilePath,
  messageAuthorizesExternalImagePath,
  threadFileMentionTerms,
} from "../assets/ThreadAssetAuthorization.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { issueAssetUrl } from "../assets/AssetAccess.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import { classifyHostPaths } from "../workspace/hostPathExistence.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as CodeGitService from "../code/CodeGitService.ts";
import * as CodeLspService from "../code/CodeLspService.ts";
import * as CodeDebugService from "../code/CodeDebugService.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as VcsProvisioningService from "../vcs/VcsProvisioningService.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ReviewService from "../review/ReviewService.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ByteBoundedResyncBuffer from "../stream/ByteBoundedResyncBuffer.ts";
import * as ProjectFolderRemoval from "../project/ProjectFolderRemoval.ts";
import { ThreadArtifactService } from "../artifacts/ThreadArtifactService.ts";
import {
  buildArtifactCreateRequestPrompt,
  buildArtifactRevisionRequestPrompt,
} from "../artifacts/artifactRequestPrompts.ts";
import { resolveOwningThreadIdWith } from "../mcp/owningThread.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import {
  TERMINAL_STREAM_MAX_BYTES,
  TERMINAL_STREAM_MAX_ITEMS,
  filesystemBrowseFailureContext,
  nowIso,
  projectEntriesFailureContext,
  projectFileFailureContext,
  terminalResyncRequired,
  terminalStreamEventByteSize,
} from "./helpers.ts";
import { type WorkspaceWsHandlers, type WsRpcSessionContext } from "./shared.ts";

export const makeWorkspaceRpcHandlers = (
  ctx: WsRpcSessionContext,
  deps: {
    readonly dispatchNormalizedCommand: (
      command: OrchestrationCommand,
    ) => Effect.Effect<{ readonly sequence: number }, OrchestrationDispatchCommandError>;
  },
) =>
  Effect.gen(function* () {
    const { currentSessionId, observeRpcEffect, observeRpcStream, randomUUID, serverCommandId } =
      ctx;
    const { dispatchNormalizedCommand } = deps;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcessPlatform;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
    const externalLauncher = yield* ExternalLauncher.ExternalLauncher;
    const executableConfirmations = createExecutableConfirmations(platform, () =>
      performance.now(),
    );
    const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
    const review = yield* ReviewService.ReviewService;
    const vcsProvisioning = yield* VcsProvisioningService.VcsProvisioningService;
    const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const terminalManager = yield* TerminalManager.TerminalManager;
    const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
    const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
    const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
    const codeGitService = yield* CodeGitService.CodeGitService;
    const codeLspService = yield* CodeLspService.CodeLspService;
    const codeDebugService = yield* CodeDebugService.CodeDebugService;
    const sourceControlRepositories =
      yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const projectFolderRemoval = yield* ProjectFolderRemoval.ProjectFolderRemoval;
    const threadArtifacts = yield* ThreadArtifactService;

    const checkFolderRemoval = (projectId: ProjectId) =>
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
        });
        return { check };
      });

    const workspaceAuth = yield* makeWorkspaceAuthorizer;
    const {
      canonicalizePathBestEffort,
      isSensitiveHostPath,
      loadAuthorizedWorkspaceRoots,
      verifyAuthorizedWorkspaceCwd,
      canonicalKeybindingsPath,
      canonicalLogsDir,
    } = workspaceAuth;

    const requireCodeWorkspace = (operation: string, cwd: string) =>
      Effect.gen(function* () {
        const check = yield* verifyAuthorizedWorkspaceCwd(cwd);
        if (!check.authorized) {
          return yield* new CodeIdeError({
            operation,
            detail: "Workspace directory is not authorized.",
          });
        }
      });

    const requireGitWorkspace = (operation: string, cwd: string) =>
      Effect.gen(function* () {
        const check = yield* verifyAuthorizedWorkspaceCwd(cwd);
        if (!check.authorized) {
          return yield* new GitCommandError({
            operation,
            command: operation,
            cwd,
            detail: "Workspace directory is not authorized.",
          });
        }
      });

    const authorizeEditorTarget = (
      rawTarget: string,
      editor: ExternalLauncher.LaunchEditorInput["editor"],
    ) =>
      Effect.gen(function* () {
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
        const canonicalTarget = yield* canonicalizePathBestEffort(validated.filePath);
        if (
          canonicalTarget === canonicalKeybindingsPath ||
          isPathWithinCanonicalRoot(canonicalTarget, canonicalLogsDir)
        ) {
          return;
        }
        if (isSensitiveHostPath(canonicalTarget)) {
          return yield* new ExternalLauncherEditorSpawnError({
            editor,
            target: rawTarget,
            command: editor,
            args: [],
            cause: new Error(`Refused to open sensitive host path in editor: ${rawTarget}`),
          });
        }
        const canonicalRoots = yield* loadAuthorizedWorkspaceRoots();
        if (!canonicalRoots.some((root) => isPathWithinCanonicalRoot(canonicalTarget, root))) {
          return yield* new ExternalLauncherEditorSpawnError({
            editor,
            target: rawTarget,
            command: editor,
            args: [],
            cause: new Error(`Editor target is outside registered workspaces: ${rawTarget}`),
          });
        }
      });

    const refreshGitStatus = (cwd: string) =>
      vcsStatusBroadcaster
        .refreshStatus(cwd)
        .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid);

    const handlers: WorkspaceWsHandlers = {
      [WS_METHODS.sourceControlLookupRepository]: (input) =>
        observeRpcEffect(
          WS_METHODS.sourceControlLookupRepository,
          Effect.gen(function* () {
            if (input.cwd !== undefined) {
              const check = yield* verifyAuthorizedWorkspaceCwd(input.cwd);
              if (!check.authorized) {
                return yield* new SourceControlRepositoryError({
                  operation: "lookupRepository",
                  provider: input.provider,
                  detail: "Workspace directory is not authorized.",
                });
              }
            }
            return yield* sourceControlRepositories.lookupRepository(input);
          }),
          {
            "rpc.aggregate": "source-control",
          },
        ),
      [WS_METHODS.sourceControlCloneRepository]: (input) =>
        observeRpcEffect(
          WS_METHODS.sourceControlCloneRepository,
          sourceControlRepositories.cloneRepository(input),
          {
            "rpc.aggregate": "source-control",
          },
        ),
      [WS_METHODS.sourceControlPublishRepository]: (input) =>
        observeRpcEffect(
          WS_METHODS.sourceControlPublishRepository,
          Effect.gen(function* () {
            const check = yield* verifyAuthorizedWorkspaceCwd(input.cwd);
            if (!check.authorized) {
              return yield* new SourceControlRepositoryError({
                operation: "publishRepository",
                provider: input.provider,
                detail: "Workspace directory is not authorized.",
              });
            }
            return yield* sourceControlRepositories
              .publishRepository(input)
              .pipe(Effect.tap(() => refreshGitStatus(input.cwd)));
          }),
          {
            "rpc.aggregate": "source-control",
          },
        ),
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
          checkFolderRemoval(input.projectId).pipe(Effect.map(({ check }) => check)),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.projectsRemoveWithFolder]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsRemoveWithFolder,
          Effect.gen(function* () {
            const { check } = yield* checkFolderRemoval(input.projectId);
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
            Effect.andThen(externalLauncher.launchEditor(input)),
          ),
          {
            "rpc.aggregate": "workspace",
          },
        ),
      [WS_METHODS.shellInspectExecutable]: ({ path: targetPath }) =>
        observeRpcEffect(
          WS_METHODS.shellInspectExecutable,
          Effect.gen(function* () {
            const expanded = expandHostHomePath(targetPath, NodeOS.homedir());
            const check = yield* verifyAuthorizedWorkspaceCwd(expanded);
            if (!check.authorized) {
              return yield* new EnvironmentAuthorizationError({
                message: "Executable inspection is restricted to authorized workspaces.",
                requiredScope: AuthOrchestrationReadScope,
              });
            }
            return yield* Effect.promise(() => executableConfirmations.inspect(expanded));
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
      [WS_METHODS.codeGitBlame]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeGitBlame,
          requireCodeWorkspace("gitBlame", input.cwd).pipe(
            Effect.andThen(codeGitService.blameFile(input)),
          ),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeGitFileHistory]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeGitFileHistory,
          requireCodeWorkspace("gitFileHistory", input.cwd).pipe(
            Effect.andThen(codeGitService.fileHistory(input)),
          ),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeGitRevisionDiff]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeGitRevisionDiff,
          requireCodeWorkspace("gitRevisionDiff", input.cwd).pipe(
            Effect.andThen(codeGitService.revisionDiff(input)),
          ),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeGitWorkingDiffMarkers]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeGitWorkingDiffMarkers,
          requireCodeWorkspace("gitWorkingDiffMarkers", input.cwd).pipe(
            Effect.andThen(codeGitService.workingDiffMarkers(input)),
          ),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeLspStatus]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeLspStatus,
          requireCodeWorkspace("lspStatus", input.cwd).pipe(
            Effect.andThen(codeLspService.status(input)),
          ),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeLspSyncDocument]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeLspSyncDocument,
          requireCodeWorkspace("lspSyncDocument", input.cwd).pipe(
            Effect.andThen(codeLspService.syncDocument(input)),
          ),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeLspComplete]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeLspComplete,
          requireCodeWorkspace("lspComplete", input.cwd).pipe(
            Effect.andThen(codeLspService.complete(input)),
          ),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeLspHover]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeLspHover,
          requireCodeWorkspace("lspHover", input.cwd).pipe(
            Effect.andThen(codeLspService.hover(input)),
          ),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeLspDefinition]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeLspDefinition,
          requireCodeWorkspace("lspDefinition", input.cwd).pipe(
            Effect.andThen(codeLspService.definition(input)),
          ),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeDebugDetectConfigs]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeDebugDetectConfigs,
          requireCodeWorkspace("debugDetectConfigs", input.cwd).pipe(
            Effect.andThen(codeDebugService.detectConfigs(input)),
          ),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeDebugStart]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeDebugStart,
          requireCodeWorkspace("debugStart", input.cwd).pipe(
            Effect.andThen(
              input.program
                ? requireCodeWorkspace("debugStart", path.resolve(input.cwd, input.program))
                : Effect.void,
            ),
            Effect.andThen(codeDebugService.start(input)),
          ),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeDebugControl]: (input) =>
        observeRpcEffect(WS_METHODS.codeDebugControl, codeDebugService.control(input), {
          "rpc.aggregate": "code",
        }),
      [WS_METHODS.codeDebugSetBreakpoints]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeDebugSetBreakpoints,
          codeDebugService.setBreakpoints(input),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeDebugEvaluate]: (input) =>
        observeRpcEffect(WS_METHODS.codeDebugEvaluate, codeDebugService.evaluate(input), {
          "rpc.aggregate": "code",
        }),
      [WS_METHODS.codeDebugGetState]: (input) =>
        observeRpcEffect(WS_METHODS.codeDebugGetState, codeDebugService.getState(input), {
          "rpc.aggregate": "code",
        }),
      [WS_METHODS.filesystemBrowse]: (input) =>
        observeRpcEffect(
          WS_METHODS.filesystemBrowse,
          workspaceEntries.browse(input).pipe(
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
          classifyHostPaths(input.paths).pipe(Effect.map((entries) => ({ entries }))),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.assetsCreateUrl]: (input) =>
        observeRpcEffect(
          WS_METHODS.assetsCreateUrl,
          Effect.gen(function* () {
            if (
              input.resource._tag === "artifact-revision" ||
              input.resource._tag === "artifact-icon"
            ) {
              const artifactResource = input.resource;
              const detail = yield* threadArtifacts
                .get({
                  threadId: artifactResource.threadId,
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
              return yield* issueAssetUrl({ resource: artifactResource });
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
      [WS_METHODS.threadArtifactsList]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsList,
          Effect.gen(function* () {
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            return yield* threadArtifacts.list({ ...input, threadId: artifactThreadId });
          }),
          {
            "rpc.aggregate": "artifacts",
          },
        ),
      [WS_METHODS.threadArtifactsGet]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsGet,
          Effect.gen(function* () {
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            return yield* threadArtifacts.get({ ...input, threadId: artifactThreadId });
          }),
          {
            "rpc.aggregate": "artifacts",
          },
        ),
      [WS_METHODS.threadArtifactsRequest]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsRequest,
          Effect.gen(function* () {
            const thread = yield* projectionSnapshotQuery.getThreadShellById(input.threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new ThreadArtifactStorageError({
                    operation: "loading the owning thread",
                    cause,
                  }),
              ),
            );
            if (Option.isNone(thread)) {
              return yield* new ThreadArtifactNotFoundError({ threadId: input.threadId });
            }
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            const detail = yield* threadArtifacts.createPendingRequest({
              ...input,
              threadId: artifactThreadId,
            });
            const createdAt = yield* nowIso;
            const prompt = buildArtifactCreateRequestPrompt({
              artifactId: detail.artifact.artifactId,
              key: detail.artifact.key,
              description: input.description,
              requestedTitle: detail.artifact.pendingRequest?.requestedTitle ?? null,
            });
            yield* Effect.gen(function* () {
              if (thread.value.interactionMode === "plan") {
                yield* dispatchNormalizedCommand({
                  type: "thread.interaction-mode.set",
                  commandId: yield* serverCommandId("artifact-request-interaction-mode"),
                  threadId: input.threadId,
                  interactionMode: "default",
                  createdAt,
                });
              }
              const commandId = yield* serverCommandId("artifact-request-turn-start");
              const messageId = MessageId.make(yield* randomUUID);
              yield* dispatchNormalizedCommand({
                type: "thread.turn.start",
                commandId,
                threadId: input.threadId,
                message: {
                  messageId,
                  role: "user",
                  text: prompt,
                  attachments: [],
                },
                modelSelection: thread.value.modelSelection,
                runtimeMode: thread.value.runtimeMode,
                interactionMode:
                  thread.value.interactionMode === "plan"
                    ? "default"
                    : thread.value.interactionMode,
                createdAt,
              });
            }).pipe(
              Effect.catch((cause) =>
                threadArtifacts
                  .cancelPendingRequest({
                    threadId: artifactThreadId,
                    artifactId: detail.artifact.artifactId,
                  })
                  .pipe(
                    Effect.ignoreCause({ log: true }),
                    Effect.andThen(
                      Effect.fail(
                        new ThreadArtifactStorageError({
                          operation: "starting the artifact request turn",
                          cause,
                        }),
                      ),
                    ),
                  ),
              ),
            );
            return detail;
          }),
          { "rpc.aggregate": "artifacts" },
        ),
      [WS_METHODS.threadArtifactsRequestRevision]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsRequestRevision,
          Effect.gen(function* () {
            const thread = yield* projectionSnapshotQuery.getThreadShellById(input.threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new ThreadArtifactStorageError({
                    operation: "loading the owning thread",
                    cause,
                  }),
              ),
            );
            if (Option.isNone(thread)) {
              return yield* new ThreadArtifactNotFoundError({ threadId: input.threadId });
            }
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            const priorPending = yield* threadArtifacts
              .get({ threadId: artifactThreadId, artifactId: input.artifactId })
              .pipe(
                Effect.map((existing) => existing.artifact.pendingRequest ?? null),
                Effect.orElseSucceed(() => null),
              );
            const detail = yield* threadArtifacts.createRevisionRequest({
              ...input,
              threadId: artifactThreadId,
            });
            const createdAt = yield* nowIso;
            const prompt = buildArtifactRevisionRequestPrompt({
              artifactId: detail.artifact.artifactId,
              key: detail.artifact.key,
              currentTitle: detail.artifact.title,
              currentRevision: detail.artifact.currentRevision,
              kind: detail.artifact.kind,
              description: input.description,
              requestedTitle: detail.artifact.pendingRequest?.requestedTitle ?? null,
            });
            yield* Effect.gen(function* () {
              if (thread.value.interactionMode === "plan") {
                yield* dispatchNormalizedCommand({
                  type: "thread.interaction-mode.set",
                  commandId: yield* serverCommandId("artifact-revision-interaction-mode"),
                  threadId: input.threadId,
                  interactionMode: "default",
                  createdAt,
                });
              }
              const commandId = yield* serverCommandId("artifact-revision-turn-start");
              const messageId = MessageId.make(yield* randomUUID);
              yield* dispatchNormalizedCommand({
                type: "thread.turn.start",
                commandId,
                threadId: input.threadId,
                message: {
                  messageId,
                  role: "user",
                  text: prompt,
                  attachments: [],
                },
                modelSelection: thread.value.modelSelection,
                runtimeMode: thread.value.runtimeMode,
                interactionMode:
                  thread.value.interactionMode === "plan"
                    ? "default"
                    : thread.value.interactionMode,
                createdAt,
              });
            }).pipe(
              Effect.catch((cause) => {
                const rollback =
                  priorPending?.kind === "revise"
                    ? threadArtifacts
                        .createRevisionRequest({
                          threadId: artifactThreadId,
                          artifactId: detail.artifact.artifactId,
                          description: priorPending.prompt,
                          ...(priorPending.requestedTitle !== null
                            ? { title: priorPending.requestedTitle }
                            : {}),
                        })
                        .pipe(Effect.asVoid)
                    : threadArtifacts
                        .cancelPendingRequest({
                          threadId: artifactThreadId,
                          artifactId: detail.artifact.artifactId,
                        })
                        .pipe(Effect.asVoid);
                return rollback.pipe(
                  Effect.ignoreCause({ log: true }),
                  Effect.andThen(
                    Effect.fail(
                      new ThreadArtifactStorageError({
                        operation: "starting the artifact revision turn",
                        cause,
                      }),
                    ),
                  ),
                );
              }),
            );
            return detail;
          }),
          { "rpc.aggregate": "artifacts" },
        ),
      [WS_METHODS.threadArtifactsCancelRequest]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsCancelRequest,
          Effect.gen(function* () {
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            return yield* threadArtifacts.cancelPendingRequest({
              ...input,
              threadId: artifactThreadId,
            });
          }),
          { "rpc.aggregate": "artifacts" },
        ),
      [WS_METHODS.threadArtifactsArchive]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsArchive,
          Effect.gen(function* () {
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            return yield* threadArtifacts.setArchived({
              ...input,
              threadId: artifactThreadId,
              archived: true,
            });
          }),
          { "rpc.aggregate": "artifacts" },
        ),
      [WS_METHODS.threadArtifactsRestore]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsRestore,
          Effect.gen(function* () {
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            return yield* threadArtifacts.setArchived({
              ...input,
              threadId: artifactThreadId,
              archived: false,
            });
          }),
          { "rpc.aggregate": "artifacts" },
        ),
      [WS_METHODS.threadArtifactsDelete]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsDelete,
          Effect.gen(function* () {
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            return yield* threadArtifacts.deleteArtifact({
              ...input,
              threadId: artifactThreadId,
            });
          }),
          {
            "rpc.aggregate": "artifacts",
          },
        ),
      [WS_METHODS.threadArtifactsSubscribe]: (input) =>
        observeRpcStream(
          WS_METHODS.threadArtifactsSubscribe,
          Stream.unwrap(
            resolveOwningThreadIdWith(projectionSnapshotQuery, input.threadId).pipe(
              Effect.map((artifactThreadId) =>
                threadArtifacts.subscribe({ ...input, threadId: artifactThreadId }),
              ),
            ),
          ),
          {
            "rpc.aggregate": "artifacts",
          },
        ),
      [WS_METHODS.vcsRefreshStatus]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsRefreshStatus,
          requireGitWorkspace("vcs.refreshStatus", input.cwd).pipe(
            Effect.andThen(vcsStatusBroadcaster.refreshStatus(input.cwd)),
          ),
          {
            "rpc.aggregate": "vcs",
          },
        ),
      [WS_METHODS.vcsPull]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsPull,
          requireGitWorkspace("vcs.pull", input.cwd).pipe(
            Effect.andThen(
              gitWorkflow.pullCurrentBranch(input.cwd).pipe(
                Effect.matchCauseEffect({
                  onFailure: (cause) => Effect.failCause(cause),
                  onSuccess: (result) =>
                    refreshGitStatus(input.cwd).pipe(
                      Effect.ignore({ log: true }),
                      Effect.as(result),
                    ),
                }),
              ),
            ),
          ),
          { "rpc.aggregate": "git" },
        ),
      [WS_METHODS.gitRunStackedAction]: (input) =>
        observeRpcStream(
          WS_METHODS.gitRunStackedAction,
          Stream.unwrap(
            requireGitWorkspace("git.runStackedAction", input.cwd).pipe(
              Effect.as(
                Stream.callback<GitActionProgressEvent, GitManagerServiceError>((queue) =>
                  gitWorkflow
                    .runStackedAction(input, {
                      actionId: input.actionId,
                      progressReporter: {
                        publish: (event) => Queue.offer(queue, event).pipe(Effect.asVoid),
                      },
                    })
                    .pipe(
                      Effect.matchCauseEffect({
                        onFailure: (cause) => Queue.failCause(queue, cause),
                        onSuccess: () =>
                          refreshGitStatus(input.cwd).pipe(
                            Effect.andThen(Queue.end(queue).pipe(Effect.asVoid)),
                          ),
                      }),
                    ),
                ),
              ),
            ),
          ),
          { "rpc.aggregate": "vcs" },
        ),
      [WS_METHODS.gitResolvePullRequest]: (input) =>
        observeRpcEffect(
          WS_METHODS.gitResolvePullRequest,
          requireGitWorkspace("git.resolvePullRequest", input.cwd).pipe(
            Effect.andThen(gitWorkflow.resolvePullRequest(input)),
          ),
          {
            "rpc.aggregate": "git",
          },
        ),
      [WS_METHODS.gitPreparePullRequestThread]: (input) =>
        observeRpcEffect(
          WS_METHODS.gitPreparePullRequestThread,
          requireGitWorkspace("git.preparePullRequestThread", input.cwd).pipe(
            Effect.andThen(
              gitWorkflow
                .preparePullRequestThread(input)
                .pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            ),
          ),
          { "rpc.aggregate": "git" },
        ),
      [WS_METHODS.vcsListRefs]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsListRefs,
          requireGitWorkspace("vcs.listRefs", input.cwd).pipe(
            Effect.andThen(gitWorkflow.listRefs(input)),
          ),
          {
            "rpc.aggregate": "vcs",
          },
        ),
      [WS_METHODS.vcsCreateWorktree]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsCreateWorktree,
          requireGitWorkspace("vcs.createWorktree", input.cwd).pipe(
            Effect.andThen(
              input.path
                ? requireGitWorkspace("vcs.createWorktree", path.resolve(input.cwd, input.path))
                : Effect.void,
            ),
            Effect.andThen(
              gitWorkflow.createWorktree(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            ),
          ),
          { "rpc.aggregate": "vcs" },
        ),
      [WS_METHODS.vcsRemoveWorktree]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsRemoveWorktree,
          requireGitWorkspace("vcs.removeWorktree", input.cwd).pipe(
            Effect.andThen(requireGitWorkspace("vcs.removeWorktree", input.path)),
            Effect.andThen(
              gitWorkflow.removeWorktree(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            ),
          ),
          { "rpc.aggregate": "vcs" },
        ),
      [WS_METHODS.vcsCreateRef]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsCreateRef,
          requireGitWorkspace("vcs.createRef", input.cwd).pipe(
            Effect.andThen(
              gitWorkflow.createRef(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            ),
          ),
          { "rpc.aggregate": "vcs" },
        ),
      [WS_METHODS.vcsSwitchRef]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsSwitchRef,
          requireGitWorkspace("vcs.switchRef", input.cwd).pipe(
            Effect.andThen(
              gitWorkflow.switchRef(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            ),
          ),
          { "rpc.aggregate": "vcs" },
        ),
      [WS_METHODS.vcsDiscardFile]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsDiscardFile,
          requireGitWorkspace("vcs.discardFile", input.cwd).pipe(
            Effect.andThen(
              gitWorkflow
                .discardFile(input)
                .pipe(
                  Effect.tap(() =>
                    Effect.all(
                      [
                        refreshGitStatus(input.cwd).pipe(Effect.ignore({ log: true })),
                        workspaceEntries.refresh(input.cwd).pipe(Effect.ignore({ log: true })),
                      ],
                      { discard: true },
                    ),
                  ),
                ),
            ),
          ),
          { "rpc.aggregate": "vcs" },
        ),
      [WS_METHODS.vcsInit]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsInit,
          Effect.gen(function* () {
            const check = yield* verifyAuthorizedWorkspaceCwd(input.cwd);
            if (!check.authorized) {
              return yield* new VcsRepositoryDetectionError({
                operation: "vcs.init",
                cwd: input.cwd,
                detail: "Workspace directory is not authorized.",
              });
            }
            return yield* vcsProvisioning
              .initRepository(input)
              .pipe(Effect.tap(() => refreshGitStatus(input.cwd)));
          }),
          { "rpc.aggregate": "vcs" },
        ),
      [WS_METHODS.reviewGetDiffPreview]: (input) =>
        observeRpcEffect(
          WS_METHODS.reviewGetDiffPreview,
          Effect.gen(function* () {
            const check = yield* verifyAuthorizedWorkspaceCwd(input.cwd);
            if (!check.authorized) {
              return yield* new VcsRepositoryDetectionError({
                operation: "ReviewService.getDiffPreview",
                cwd: input.cwd,
                detail: "Workspace directory is not authorized.",
              });
            }
            return yield* review.getDiffPreview(input);
          }),
          { "rpc.aggregate": "review" },
        ),
      [WS_METHODS.terminalOpen]: (input) =>
        observeRpcEffect(WS_METHODS.terminalOpen, terminalManager.open(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalAttach]: (input) =>
        observeRpcStream(
          WS_METHODS.terminalAttach,
          Stream.unwrap(
            Effect.gen(function* () {
              const buffer = yield* ByteBoundedResyncBuffer.make<TerminalAttachStreamItem>({
                maxBytes: TERMINAL_STREAM_MAX_BYTES,
                maxItems: TERMINAL_STREAM_MAX_ITEMS,
                resyncItem: terminalResyncRequired,
                sizeOf: terminalStreamEventByteSize,
              });
              yield* Effect.acquireRelease(
                terminalManager.attachStream(input, (event) =>
                  buffer.offer(event).pipe(Effect.asVoid),
                ),
                (unsubscribe) => Effect.sync(unsubscribe),
              );
              return buffer.stream;
            }),
          ),
          { "rpc.aggregate": "terminal" },
        ),
      [WS_METHODS.terminalList]: (input) =>
        observeRpcEffect(
          WS_METHODS.terminalList,
          terminalManager.list(input).pipe(Effect.map((terminals) => ({ terminals }))),
          { "rpc.aggregate": "terminal" },
        ),
      [WS_METHODS.terminalRead]: (input) =>
        observeRpcEffect(WS_METHODS.terminalRead, terminalManager.read(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalWrite]: (input) =>
        observeRpcEffect(WS_METHODS.terminalWrite, terminalManager.write(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalResize]: (input) =>
        observeRpcEffect(WS_METHODS.terminalResize, terminalManager.resize(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalClear]: (input) =>
        observeRpcEffect(WS_METHODS.terminalClear, terminalManager.clear(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalRestart]: (input) =>
        observeRpcEffect(WS_METHODS.terminalRestart, terminalManager.restart(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalClose]: (input) =>
        observeRpcEffect(WS_METHODS.terminalClose, terminalManager.close(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalGetLayout]: (input) =>
        observeRpcEffect(WS_METHODS.terminalGetLayout, terminalManager.getLayout(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalSetLayout]: (input, metadata) =>
        observeRpcEffect(
          WS_METHODS.terminalSetLayout,
          Effect.gen(function* () {
            const mayPublish = yield* BackgroundPolicy.mayPublishTerminalLayout(
              backgroundPolicy,
              currentSessionId,
              RpcClientId.make(metadata.client.id),
            );
            if (mayPublish) {
              return yield* terminalManager.setLayout(input);
            }
            const current = yield* terminalManager.getLayout({ threadId: input.threadId });
            // With no existing document there is nothing to fight over, so
            // let an older/unreported client establish the initial layout.
            return current.layout ?? (yield* terminalManager.setLayout(input));
          }),
          { "rpc.aggregate": "terminal" },
        ),
    };
    return handlers;
  });
