import * as Schema from "effect/Schema";
import * as Rpc from "effect/unstable/rpc/Rpc";

import {
  ThreadArtifactArchiveInput,
  ThreadArtifactCancelRequestResult,
  ThreadArtifactDeleteResult,
  ThreadArtifactDetail,
  ThreadArtifactError,
  ThreadArtifactGetInput,
  ThreadArtifactListInput,
  ThreadArtifactListResult,
  ThreadArtifactRequestInput,
  ThreadArtifactRequestRevisionInput,
  ThreadArtifactStreamItem,
} from "../artifacts.ts";
import { AssetAccessError, AssetCreateUrlInput, AssetCreateUrlResult } from "../assets.ts";
import { EnvironmentAuthorizationError } from "../auth.ts";
import { EventId, ThreadId } from "../baseSchemas.ts";
import {
  CodeDebugControlInput,
  CodeDebugDetectConfigsInput,
  CodeDebugDetectConfigsResult,
  CodeDebugEvaluateInput,
  CodeDebugEvaluateResult,
  CodeDebugGetStateInput,
  CodeDebugSessionSnapshot,
  CodeDebugSetBreakpointsInput,
  CodeDebugStartInput,
  CodeGitBlameInput,
  CodeGitBlameResult,
  CodeGitFileHistoryInput,
  CodeGitFileHistoryResult,
  CodeGitRevisionDiffInput,
  CodeGitRevisionDiffResult,
  CodeGitWorkingDiffMarkersInput,
  CodeGitWorkingDiffMarkersResult,
  CodeIdeError,
  CodeLspCompletionsResult,
  CodeLspDefinitionResult,
  CodeLspDiagnosticsResult,
  CodeLspHoverResult,
  CodeLspPositionInput,
  CodeLspStatusInput,
  CodeLspStatusResult,
  CodeLspSyncDocumentInput,
} from "../code.ts";
import { ExternalLauncherError, LaunchEditorInput } from "../editor.ts";
import {
  FilesystemBrowseError,
  FilesystemBrowseInput,
  FilesystemBrowseResult,
  FilesystemPathsExistInput,
  FilesystemPathsExistResult,
} from "../filesystem.ts";
import {
  GitActionProgressEvent,
  GitCommandError,
  GitManagerServiceError,
  GitPreparePullRequestThreadInput,
  GitPreparePullRequestThreadResult,
  GitPullRequestRefInput,
  GitResolvePullRequestResult,
  GitRunStackedActionInput,
  VcsCreateRefInput,
  VcsCreateRefResult,
  VcsCreateWorktreeInput,
  VcsCreateWorktreeResult,
  VcsDiscardFileInput,
  VcsInitInput,
  VcsListRefsInput,
  VcsListRefsResult,
  VcsPullInput,
  VcsPullResult,
  VcsRemoveWorktreeInput,
  VcsStatusInput,
  VcsStatusResult,
  VcsStatusStreamEvent,
  VcsSwitchRefInput,
  VcsSwitchRefResult,
} from "../git.ts";
import {
  ProjectCheckWorkspaceRootError,
  ProjectCheckWorkspaceRootInput,
  ProjectCheckWorkspaceRootResult,
  ProjectCreateDirectoryError,
  ProjectCreateDirectoryInput,
  ProjectCreateDirectoryResult,
  ProjectDeleteEntryError,
  ProjectDeleteEntryInput,
  ProjectDeleteEntryResult,
  ProjectFolderRemovalCheck,
  ProjectFolderRemovalError,
  ProjectFolderRemovalInput,
  ProjectListEntriesError,
  ProjectListEntriesInput,
  ProjectListEntriesResult,
  ProjectReadFileError,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectRemoveWithFolderResult,
  ProjectRenameEntryError,
  ProjectRenameEntryInput,
  ProjectRenameEntryResult,
  ProjectSearchContentsError,
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
  ProjectSearchEntriesError,
  ProjectSearchEntriesInput,
  ProjectSearchEntriesResult,
  ProjectWriteFileError,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "../project.ts";
import {
  ReviewDiffPreviewError,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewResult,
} from "../review.ts";
import {
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
  SourceControlPublishRepositoryInput,
  SourceControlPublishRepositoryResult,
  SourceControlRepositoryError,
  SourceControlRepositoryInfo,
  SourceControlRepositoryLookupInput,
} from "../sourceControl.ts";
import {
  TerminalAttachInput,
  TerminalAttachStreamItem,
  TerminalClearInput,
  TerminalCloseInput,
  TerminalError,
  TerminalEventStreamItem,
  TerminalGetLayoutInput,
  TerminalGetLayoutResult,
  TerminalLayoutStreamItem,
  TerminalListInput,
  TerminalListResult,
  TerminalMetadataStreamItem,
  TerminalOpenInput,
  TerminalReadInput,
  TerminalResizeInput,
  TerminalRestartInput,
  TerminalSessionSnapshot,
  TerminalSetLayoutInput,
  TerminalThreadLayout,
  TerminalWriteInput,
} from "../terminal.ts";
import { VcsError } from "../vcs.ts";
import { WS_METHODS } from "./methods.ts";

export const WsCodeGitBlameRpc = Rpc.make(WS_METHODS.codeGitBlame, {
  payload: CodeGitBlameInput,
  success: CodeGitBlameResult,
  error: Schema.Union([CodeIdeError, EnvironmentAuthorizationError]),
});

export const WsCodeGitFileHistoryRpc = Rpc.make(WS_METHODS.codeGitFileHistory, {
  payload: CodeGitFileHistoryInput,
  success: CodeGitFileHistoryResult,
  error: Schema.Union([CodeIdeError, EnvironmentAuthorizationError]),
});

export const WsCodeGitRevisionDiffRpc = Rpc.make(WS_METHODS.codeGitRevisionDiff, {
  payload: CodeGitRevisionDiffInput,
  success: CodeGitRevisionDiffResult,
  error: Schema.Union([CodeIdeError, EnvironmentAuthorizationError]),
});

export const WsCodeGitWorkingDiffMarkersRpc = Rpc.make(WS_METHODS.codeGitWorkingDiffMarkers, {
  payload: CodeGitWorkingDiffMarkersInput,
  success: CodeGitWorkingDiffMarkersResult,
  error: Schema.Union([CodeIdeError, EnvironmentAuthorizationError]),
});

export const WsCodeLspStatusRpc = Rpc.make(WS_METHODS.codeLspStatus, {
  payload: CodeLspStatusInput,
  success: CodeLspStatusResult,
  error: Schema.Union([CodeIdeError, EnvironmentAuthorizationError]),
});

export const WsCodeLspSyncDocumentRpc = Rpc.make(WS_METHODS.codeLspSyncDocument, {
  payload: CodeLspSyncDocumentInput,
  success: CodeLspDiagnosticsResult,
  error: Schema.Union([CodeIdeError, EnvironmentAuthorizationError]),
});

export const WsCodeLspCompleteRpc = Rpc.make(WS_METHODS.codeLspComplete, {
  payload: CodeLspPositionInput,
  success: CodeLspCompletionsResult,
  error: Schema.Union([CodeIdeError, EnvironmentAuthorizationError]),
});

export const WsCodeLspHoverRpc = Rpc.make(WS_METHODS.codeLspHover, {
  payload: CodeLspPositionInput,
  success: CodeLspHoverResult,
  error: Schema.Union([CodeIdeError, EnvironmentAuthorizationError]),
});

export const WsCodeLspDefinitionRpc = Rpc.make(WS_METHODS.codeLspDefinition, {
  payload: CodeLspPositionInput,
  success: CodeLspDefinitionResult,
  error: Schema.Union([CodeIdeError, EnvironmentAuthorizationError]),
});

export const WsCodeDebugDetectConfigsRpc = Rpc.make(WS_METHODS.codeDebugDetectConfigs, {
  payload: CodeDebugDetectConfigsInput,
  success: CodeDebugDetectConfigsResult,
  error: Schema.Union([CodeIdeError, EnvironmentAuthorizationError]),
});

export const WsCodeDebugStartRpc = Rpc.make(WS_METHODS.codeDebugStart, {
  payload: CodeDebugStartInput,
  success: CodeDebugSessionSnapshot,
  error: Schema.Union([CodeIdeError, EnvironmentAuthorizationError]),
});

export const WsCodeDebugControlRpc = Rpc.make(WS_METHODS.codeDebugControl, {
  payload: CodeDebugControlInput,
  success: CodeDebugSessionSnapshot,
  error: Schema.Union([CodeIdeError, EnvironmentAuthorizationError]),
});

export const WsCodeDebugSetBreakpointsRpc = Rpc.make(WS_METHODS.codeDebugSetBreakpoints, {
  payload: CodeDebugSetBreakpointsInput,
  success: Schema.Struct({ ok: Schema.Literal(true) }),
  error: Schema.Union([CodeIdeError, EnvironmentAuthorizationError]),
});

export const WsCodeDebugEvaluateRpc = Rpc.make(WS_METHODS.codeDebugEvaluate, {
  payload: CodeDebugEvaluateInput,
  success: CodeDebugEvaluateResult,
  error: Schema.Union([CodeIdeError, EnvironmentAuthorizationError]),
});

export const WsCodeDebugGetStateRpc = Rpc.make(WS_METHODS.codeDebugGetState, {
  payload: CodeDebugGetStateInput,
  success: CodeDebugSessionSnapshot,
  error: Schema.Union([CodeIdeError, EnvironmentAuthorizationError]),
});

export const WsSourceControlLookupRepositoryRpc = Rpc.make(
  WS_METHODS.sourceControlLookupRepository,
  {
    payload: SourceControlRepositoryLookupInput,
    success: SourceControlRepositoryInfo,
    error: Schema.Union([SourceControlRepositoryError, EnvironmentAuthorizationError]),
  },
);

export const WsSourceControlCloneRepositoryRpc = Rpc.make(WS_METHODS.sourceControlCloneRepository, {
  payload: SourceControlCloneRepositoryInput,
  success: SourceControlCloneRepositoryResult,
  error: Schema.Union([SourceControlRepositoryError, EnvironmentAuthorizationError]),
});

export const WsSourceControlPublishRepositoryRpc = Rpc.make(
  WS_METHODS.sourceControlPublishRepository,
  {
    payload: SourceControlPublishRepositoryInput,
    success: SourceControlPublishRepositoryResult,
    error: Schema.Union([SourceControlRepositoryError, EnvironmentAuthorizationError]),
  },
);

export const WsProjectsSearchEntriesRpc = Rpc.make(WS_METHODS.projectsSearchEntries, {
  payload: ProjectSearchEntriesInput,
  success: ProjectSearchEntriesResult,
  error: Schema.Union([ProjectSearchEntriesError, EnvironmentAuthorizationError]),
});

export const WsProjectsSearchContentsRpc = Rpc.make(WS_METHODS.projectsSearchContents, {
  payload: ProjectSearchContentsInput,
  success: ProjectSearchContentsResult,
  error: Schema.Union([ProjectSearchContentsError, EnvironmentAuthorizationError]),
});

export const WsProjectsCheckWorkspaceRootRpc = Rpc.make(WS_METHODS.projectsCheckWorkspaceRoot, {
  payload: ProjectCheckWorkspaceRootInput,
  success: ProjectCheckWorkspaceRootResult,
  error: Schema.Union([ProjectCheckWorkspaceRootError, EnvironmentAuthorizationError]),
});

export const WsProjectsCheckFolderRemovalRpc = Rpc.make(WS_METHODS.projectsCheckFolderRemoval, {
  payload: ProjectFolderRemovalInput,
  success: ProjectFolderRemovalCheck,
  error: Schema.Union([ProjectFolderRemovalError, EnvironmentAuthorizationError]),
});

export const WsProjectsRemoveWithFolderRpc = Rpc.make(WS_METHODS.projectsRemoveWithFolder, {
  payload: ProjectFolderRemovalInput,
  success: ProjectRemoveWithFolderResult,
  error: Schema.Union([ProjectFolderRemovalError, EnvironmentAuthorizationError]),
});

export const WsProjectsListEntriesRpc = Rpc.make(WS_METHODS.projectsListEntries, {
  payload: ProjectListEntriesInput,
  success: ProjectListEntriesResult,
  error: Schema.Union([ProjectListEntriesError, EnvironmentAuthorizationError]),
});

export const WsProjectsReadFileRpc = Rpc.make(WS_METHODS.projectsReadFile, {
  payload: ProjectReadFileInput,
  success: ProjectReadFileResult,
  error: Schema.Union([ProjectReadFileError, EnvironmentAuthorizationError]),
});

export const WsProjectsWriteFileRpc = Rpc.make(WS_METHODS.projectsWriteFile, {
  payload: ProjectWriteFileInput,
  success: ProjectWriteFileResult,
  error: Schema.Union([ProjectWriteFileError, EnvironmentAuthorizationError]),
});

export const WsProjectsCreateDirectoryRpc = Rpc.make(WS_METHODS.projectsCreateDirectory, {
  payload: ProjectCreateDirectoryInput,
  success: ProjectCreateDirectoryResult,
  error: Schema.Union([ProjectCreateDirectoryError, EnvironmentAuthorizationError]),
});

export const WsProjectsRenameEntryRpc = Rpc.make(WS_METHODS.projectsRenameEntry, {
  payload: ProjectRenameEntryInput,
  success: ProjectRenameEntryResult,
  error: Schema.Union([ProjectRenameEntryError, EnvironmentAuthorizationError]),
});

export const WsProjectsDeleteEntryRpc = Rpc.make(WS_METHODS.projectsDeleteEntry, {
  payload: ProjectDeleteEntryInput,
  success: ProjectDeleteEntryResult,
  error: Schema.Union([ProjectDeleteEntryError, EnvironmentAuthorizationError]),
});

export const WsShellOpenInEditorRpc = Rpc.make(WS_METHODS.shellOpenInEditor, {
  payload: LaunchEditorInput,
  error: Schema.Union([ExternalLauncherError, EnvironmentAuthorizationError]),
});

export const ExecutableInspection = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("ordinary") }),
  Schema.Struct({ kind: Schema.Literal("unavailable"), fileName: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("runnable"),
    fileName: Schema.String,
    confirmationId: Schema.String,
  }),
]);
export type ExecutableInspection = typeof ExecutableInspection.Type;

export class RunExecutableError extends Schema.TaggedErrorClass<RunExecutableError>()(
  "RunExecutableError",
  { message: Schema.String },
) {}

export const WsShellInspectExecutableRpc = Rpc.make(WS_METHODS.shellInspectExecutable, {
  payload: Schema.Struct({
    path: Schema.String.check(Schema.isMaxLength(4096)),
    threadId: Schema.optional(ThreadId),
    sourceActivityId: Schema.optional(EventId),
  }),
  success: ExecutableInspection,
  error: EnvironmentAuthorizationError,
});

export const WsShellRunExecutableRpc = Rpc.make(WS_METHODS.shellRunExecutable, {
  payload: Schema.Struct({
    confirmationId: Schema.String.check(Schema.isMaxLength(64)),
    fileName: Schema.String.check(Schema.isMaxLength(1024)),
  }),
  error: Schema.Union([RunExecutableError, EnvironmentAuthorizationError]),
});

export const WsFilesystemBrowseRpc = Rpc.make(WS_METHODS.filesystemBrowse, {
  payload: FilesystemBrowseInput,
  success: FilesystemBrowseResult,
  error: Schema.Union([FilesystemBrowseError, EnvironmentAuthorizationError]),
});

export const WsFilesystemPathsExistRpc = Rpc.make(WS_METHODS.filesystemPathsExist, {
  payload: FilesystemPathsExistInput,
  success: FilesystemPathsExistResult,
  error: EnvironmentAuthorizationError,
});

export const WsAssetsCreateUrlRpc = Rpc.make(WS_METHODS.assetsCreateUrl, {
  payload: AssetCreateUrlInput,
  success: AssetCreateUrlResult,
  error: Schema.Union([AssetAccessError, EnvironmentAuthorizationError]),
});

export const WsThreadArtifactsListRpc = Rpc.make(WS_METHODS.threadArtifactsList, {
  payload: ThreadArtifactListInput,
  success: ThreadArtifactListResult,
  error: Schema.Union([ThreadArtifactError, EnvironmentAuthorizationError]),
});

export const WsThreadArtifactsGetRpc = Rpc.make(WS_METHODS.threadArtifactsGet, {
  payload: ThreadArtifactGetInput,
  success: ThreadArtifactDetail,
  error: Schema.Union([ThreadArtifactError, EnvironmentAuthorizationError]),
});

export const WsThreadArtifactsRequestRpc = Rpc.make(WS_METHODS.threadArtifactsRequest, {
  payload: ThreadArtifactRequestInput,
  success: ThreadArtifactDetail,
  error: Schema.Union([ThreadArtifactError, EnvironmentAuthorizationError]),
});

export const WsThreadArtifactsRequestRevisionRpc = Rpc.make(
  WS_METHODS.threadArtifactsRequestRevision,
  {
    payload: ThreadArtifactRequestRevisionInput,
    success: ThreadArtifactDetail,
    error: Schema.Union([ThreadArtifactError, EnvironmentAuthorizationError]),
  },
);

export const WsThreadArtifactsCancelRequestRpc = Rpc.make(WS_METHODS.threadArtifactsCancelRequest, {
  payload: ThreadArtifactGetInput,
  success: ThreadArtifactCancelRequestResult,
  error: Schema.Union([ThreadArtifactError, EnvironmentAuthorizationError]),
});

export const WsThreadArtifactsArchiveRpc = Rpc.make(WS_METHODS.threadArtifactsArchive, {
  payload: ThreadArtifactArchiveInput,
  success: ThreadArtifactDetail,
  error: Schema.Union([ThreadArtifactError, EnvironmentAuthorizationError]),
});

export const WsThreadArtifactsRestoreRpc = Rpc.make(WS_METHODS.threadArtifactsRestore, {
  payload: ThreadArtifactArchiveInput,
  success: ThreadArtifactDetail,
  error: Schema.Union([ThreadArtifactError, EnvironmentAuthorizationError]),
});

export const WsThreadArtifactsDeleteRpc = Rpc.make(WS_METHODS.threadArtifactsDelete, {
  payload: ThreadArtifactGetInput,
  success: ThreadArtifactDeleteResult,
  error: Schema.Union([ThreadArtifactError, EnvironmentAuthorizationError]),
});

export const WsThreadArtifactsSubscribeRpc = Rpc.make(WS_METHODS.threadArtifactsSubscribe, {
  payload: ThreadArtifactListInput,
  success: ThreadArtifactStreamItem,
  error: Schema.Union([ThreadArtifactError, EnvironmentAuthorizationError]),
  stream: true,
});

export const WsSubscribeVcsStatusRpc = Rpc.make(WS_METHODS.subscribeVcsStatus, {
  payload: VcsStatusInput,
  success: VcsStatusStreamEvent,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
  stream: true,
});

export const WsVcsPullRpc = Rpc.make(WS_METHODS.vcsPull, {
  payload: VcsPullInput,
  success: VcsPullResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

export const WsVcsRefreshStatusRpc = Rpc.make(WS_METHODS.vcsRefreshStatus, {
  payload: VcsStatusInput,
  success: VcsStatusResult,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
});

export const WsGitRunStackedActionRpc = Rpc.make(WS_METHODS.gitRunStackedAction, {
  payload: GitRunStackedActionInput,
  success: GitActionProgressEvent,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
  stream: true,
});

export const WsGitResolvePullRequestRpc = Rpc.make(WS_METHODS.gitResolvePullRequest, {
  payload: GitPullRequestRefInput,
  success: GitResolvePullRequestResult,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
});

export const WsGitPreparePullRequestThreadRpc = Rpc.make(WS_METHODS.gitPreparePullRequestThread, {
  payload: GitPreparePullRequestThreadInput,
  success: GitPreparePullRequestThreadResult,
  error: Schema.Union([GitManagerServiceError, EnvironmentAuthorizationError]),
});

export const WsVcsListRefsRpc = Rpc.make(WS_METHODS.vcsListRefs, {
  payload: VcsListRefsInput,
  success: VcsListRefsResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

export const WsVcsCreateWorktreeRpc = Rpc.make(WS_METHODS.vcsCreateWorktree, {
  payload: VcsCreateWorktreeInput,
  success: VcsCreateWorktreeResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

export const WsVcsRemoveWorktreeRpc = Rpc.make(WS_METHODS.vcsRemoveWorktree, {
  payload: VcsRemoveWorktreeInput,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

export const WsVcsCreateRefRpc = Rpc.make(WS_METHODS.vcsCreateRef, {
  payload: VcsCreateRefInput,
  success: VcsCreateRefResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

export const WsVcsSwitchRefRpc = Rpc.make(WS_METHODS.vcsSwitchRef, {
  payload: VcsSwitchRefInput,
  success: VcsSwitchRefResult,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

export const WsVcsDiscardFileRpc = Rpc.make(WS_METHODS.vcsDiscardFile, {
  payload: VcsDiscardFileInput,
  error: Schema.Union([GitCommandError, EnvironmentAuthorizationError]),
});

export const WsVcsInitRpc = Rpc.make(WS_METHODS.vcsInit, {
  payload: VcsInitInput,
  error: Schema.Union([VcsError, EnvironmentAuthorizationError]),
});

/**
 * Ephemeral live diff preview for compact/mobile surfaces.
 * Not the persisted T3 Review model. Future review sessions should use
 * review.open* + review.getSnapshot.
 */
export const WsReviewGetDiffPreviewRpc = Rpc.make(WS_METHODS.reviewGetDiffPreview, {
  payload: ReviewDiffPreviewInput,
  success: ReviewDiffPreviewResult,
  error: Schema.Union([ReviewDiffPreviewError, EnvironmentAuthorizationError]),
});

export const WsTerminalOpenRpc = Rpc.make(WS_METHODS.terminalOpen, {
  payload: TerminalOpenInput,
  success: TerminalSessionSnapshot,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

export const WsTerminalAttachRpc = Rpc.make(WS_METHODS.terminalAttach, {
  payload: TerminalAttachInput,
  success: TerminalAttachStreamItem,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
  stream: true,
});

export const WsTerminalListRpc = Rpc.make(WS_METHODS.terminalList, {
  payload: TerminalListInput,
  success: TerminalListResult,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

export const WsTerminalReadRpc = Rpc.make(WS_METHODS.terminalRead, {
  payload: TerminalReadInput,
  success: TerminalSessionSnapshot,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

export const WsTerminalWriteRpc = Rpc.make(WS_METHODS.terminalWrite, {
  payload: TerminalWriteInput,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

export const WsTerminalResizeRpc = Rpc.make(WS_METHODS.terminalResize, {
  payload: TerminalResizeInput,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

export const WsTerminalClearRpc = Rpc.make(WS_METHODS.terminalClear, {
  payload: TerminalClearInput,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

export const WsTerminalRestartRpc = Rpc.make(WS_METHODS.terminalRestart, {
  payload: TerminalRestartInput,
  success: TerminalSessionSnapshot,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

export const WsTerminalCloseRpc = Rpc.make(WS_METHODS.terminalClose, {
  payload: TerminalCloseInput,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

export const WsSubscribeTerminalEventsRpc = Rpc.make(WS_METHODS.subscribeTerminalEvents, {
  payload: Schema.Struct({}),
  success: TerminalEventStreamItem,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsSubscribeTerminalMetadataRpc = Rpc.make(WS_METHODS.subscribeTerminalMetadata, {
  payload: Schema.Struct({}),
  success: TerminalMetadataStreamItem,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsSubscribeTerminalLayoutsRpc = Rpc.make(WS_METHODS.subscribeTerminalLayouts, {
  payload: Schema.Struct({}),
  success: TerminalLayoutStreamItem,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsTerminalGetLayoutRpc = Rpc.make(WS_METHODS.terminalGetLayout, {
  payload: TerminalGetLayoutInput,
  success: TerminalGetLayoutResult,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});

export const WsTerminalSetLayoutRpc = Rpc.make(WS_METHODS.terminalSetLayout, {
  payload: TerminalSetLayoutInput,
  success: TerminalThreadLayout,
  error: Schema.Union([TerminalError, EnvironmentAuthorizationError]),
});
