import type { AssetCreateUrlInput, AssetCreateUrlResult } from "../assets.ts";
import type {
  AuthAccessTokenResult,
  AuthSessionState,
  AuthWebSocketTicketResult,
} from "../auth.ts";
import type { DesktopPermissionsBridge } from "../desktopPermissions.ts";
import type { ExecutionEnvironmentDescriptor } from "../environment.ts";
import type { FilesystemBrowseInput, FilesystemBrowseResult } from "../filesystem.ts";
import type {
  GitPreparePullRequestThreadInput,
  GitPreparePullRequestThreadResult,
  GitPullRequestRefInput,
  GitResolvePullRequestResult,
  VcsCreateRefInput,
  VcsCreateRefResult,
  VcsCreateWorktreeInput,
  VcsCreateWorktreeResult,
  VcsInitInput,
  VcsListRefsInput,
  VcsListRefsResult,
  VcsPullInput,
  VcsPullResult,
  VcsRemoveWorktreeInput,
  VcsStatusInput,
  VcsStatusResult,
  VcsSwitchRefInput,
  VcsSwitchRefResult,
} from "../git.ts";
import type {
  ClientOrchestrationCommand,
  OrchestrationGetFullThreadDiffInput,
  OrchestrationGetFullThreadDiffResult,
  OrchestrationGetTurnDiffInput,
  OrchestrationGetTurnDiffResult,
  OrchestrationShellSnapshot,
  OrchestrationShellStreamItem,
  OrchestrationSubscribeThreadInput,
  OrchestrationThreadStreamItem,
} from "../orchestration.ts";
import type {
  DiscoveredLocalServerList,
  PreviewCloseInput,
  PreviewCloseResult,
  PreviewEvent,
  PreviewListInput,
  PreviewListResult,
  PreviewNavigateInput,
  PreviewOpenInput,
  PreviewRefreshInput,
  PreviewReportStatusInput,
  PreviewResizeInput,
  PreviewSessionSnapshot,
} from "../preview.ts";
import type {
  PreviewAutomationHost,
  PreviewAutomationHostFocus,
  PreviewAutomationResponse,
  PreviewAutomationStreamEvent,
} from "../previewAutomation.ts";
import type {
  ProjectCreateDirectoryInput,
  ProjectCreateDirectoryResult,
  ProjectDeleteEntryInput,
  ProjectDeleteEntryResult,
  ProjectListEntriesInput,
  ProjectListEntriesResult,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectRenameEntryInput,
  ProjectRenameEntryResult,
  ProjectSearchEntriesInput,
  ProjectSearchEntriesResult,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "../project.ts";
import type { AdvertisedEndpoint } from "../remoteAccess.ts";
import type { ReviewDiffPreviewInput, ReviewDiffPreviewResult } from "../review.ts";
import type { ClientSettings } from "../settings.ts";
import type {
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
  SourceControlPublishRepositoryInput,
  SourceControlPublishRepositoryResult,
  SourceControlRepositoryInfo,
  SourceControlRepositoryLookupInput,
} from "../sourceControl.ts";
import type {
  TerminalAttachInput,
  TerminalAttachStreamEvent,
  TerminalClearInput,
  TerminalCloseInput,
  TerminalListInput,
  TerminalListResult,
  TerminalMetadataStreamEvent,
  TerminalOpenInput,
  TerminalReadInput,
  TerminalResizeInput,
  TerminalRestartInput,
  TerminalSessionSnapshot,
  TerminalWriteInput,
} from "../terminal.ts";
import type {
  ContextMenuItem,
  DesktopAppBranding,
  DesktopComposerClipboardInput,
  DesktopDiscoveredSshHost,
  DesktopEnvironmentBootstrap,
  DesktopLanDiscoveryState,
  DesktopLanPairingApprovedEvent,
  DesktopLanPairingCompletionInput,
  DesktopLanPairingRequestInput,
  DesktopLanPairingRequestResult,
  DesktopLanPeer,
  DesktopLaunchAtStartupState,
  DesktopMenuBarStats,
  DesktopPrimaryConnectionPhase,
  DesktopOrchestratorBubbleBridge,
  DesktopServerExposureMode,
  DesktopServerExposureState,
  DesktopSshEnvironmentBootstrap,
  DesktopSshEnvironmentTarget,
  DesktopSshPasswordPromptRequest,
  DesktopTheme,
  DesktopVoiceTranscriptionInput,
  DesktopVoiceTranscriptionResult,
  DesktopWslState,
  PickFolderOptions,
} from "./desktopCore.ts";
import type { DesktopPreviewBridge } from "./preview.ts";
import type {
  DesktopHostElevationBridge,
  DesktopRemoteControlCaptureInput,
  DesktopRemoteControlCaptureSources,
  DesktopRemoteControlCopyResult,
  DesktopRemoteControlFrame,
  DesktopRemoteControlHostState,
  DesktopRemoteControlInput,
  DesktopRemoteControlInputResult,
} from "./remoteControlAndElevation.ts";

export interface DesktopBridge {
  /** Embedder page zoom, independent of the hosted preview page zoom. */
  getAppZoomFactor?: () => number;
  getAppBranding: () => DesktopAppBranding | null;
  // One bootstrap per pool instance currently registered with bootstrap
  // info (omits instances whose backend hasn't produced a config yet).
  // The primary backend is identified by id === PRIMARY_LOCAL_ENVIRONMENT_ID.
  getLocalEnvironmentBootstraps: () => readonly DesktopEnvironmentBootstrap[];
  getLocalEnvironmentBootstrapsAsync?: () => Promise<readonly DesktopEnvironmentBootstrap[]>;
  getLocalEnvironmentBearerToken: () => Promise<string>;
  getClientSettings: () => Promise<ClientSettings | null>;
  setClientSettings: (settings: ClientSettings) => Promise<void>;
  getConnectionCatalog?: () => Promise<string | null>;
  setConnectionCatalog?: (catalog: string) => Promise<boolean>;
  clearConnectionCatalog?: () => Promise<void>;
  discoverSshHosts: () => Promise<readonly DesktopDiscoveredSshHost[]>;
  ensureSshEnvironment: (
    target: DesktopSshEnvironmentTarget,
    options?: { issuePairingToken?: boolean },
  ) => Promise<DesktopSshEnvironmentBootstrap>;
  disconnectSshEnvironment: (target: DesktopSshEnvironmentTarget) => Promise<void>;
  fetchSshEnvironmentDescriptor: (httpBaseUrl: string) => Promise<ExecutionEnvironmentDescriptor>;
  bootstrapSshBearerSession: (
    httpBaseUrl: string,
    credential: string,
  ) => Promise<AuthAccessTokenResult>;
  fetchSshSessionState: (httpBaseUrl: string, bearerToken: string) => Promise<AuthSessionState>;
  issueSshWebSocketTicket: (
    httpBaseUrl: string,
    bearerToken: string,
  ) => Promise<AuthWebSocketTicketResult>;
  onSshPasswordPrompt: (listener: (request: DesktopSshPasswordPromptRequest) => void) => () => void;
  resolveSshPasswordPrompt: (requestId: string, password: string | null) => Promise<void>;
  getServerExposureState: () => Promise<DesktopServerExposureState>;
  setServerExposureMode: (mode: DesktopServerExposureMode) => Promise<DesktopServerExposureState>;
  setTailscaleServeEnabled: (input: {
    readonly enabled: boolean;
    readonly port?: number;
  }) => Promise<DesktopServerExposureState>;
  reconcileTailscaleServe: () => Promise<DesktopServerExposureState>;
  getAdvertisedEndpoints: () => Promise<readonly AdvertisedEndpoint[]>;
  listLanPeers: () => Promise<readonly DesktopLanPeer[]>;
  getLanDiscoveryState: () => Promise<DesktopLanDiscoveryState>;
  requestLanPairing: (
    input: DesktopLanPairingRequestInput,
  ) => Promise<DesktopLanPairingRequestResult>;
  completeLanPairing: (input: DesktopLanPairingCompletionInput) => Promise<void>;
  onLanPairingEvent: (listener: (event: DesktopLanPairingApprovedEvent) => void) => () => void;
  getWslState: () => Promise<DesktopWslState>;
  setWslBackendEnabled: (enabled: boolean) => Promise<DesktopWslState>;
  setWslDistro: (distro: string | null) => Promise<DesktopWslState>;
  setWslOnly: (enabled: boolean) => Promise<DesktopWslState>;
  /** Launch-at-startup state on Windows and macOS desktop builds. Undefined in web builds and older preloads. */
  getLaunchAtStartupState?: () => Promise<DesktopLaunchAtStartupState>;
  setLaunchAtStartupEnabled?: (enabled: boolean) => Promise<DesktopLaunchAtStartupState>;
  pickFolder: (options?: PickFolderOptions) => Promise<string | null>;
  confirm: (message: string) => Promise<boolean>;
  setTheme: (theme: DesktopTheme) => Promise<void>;
  showContextMenu: <T extends string>(
    items: readonly ContextMenuItem<T>[],
    position?: { x: number; y: number },
  ) => Promise<T | null>;
  openExternal: (url: string) => Promise<boolean>;
  saveThreadExportJson: (input: {
    readonly filename: string;
    readonly contents: string;
  }) => Promise<string>;
  /** Returns false when the path is missing or is not absolute on this desktop host. */
  revealFile: (path: string) => Promise<boolean>;
  /**
   * Open a file with the system's default application. Resolves to an empty
   * string on success, or a human-readable reason it could not be opened.
   */
  openPath: (path: string) => Promise<string>;
  writeComposerClipboard: (input: DesktopComposerClipboardInput) => Promise<boolean>;
  setVoiceCaptureSystemAudioMuted: (input: {
    readonly owner: "dictation" | "orchestrator";
    readonly muted: boolean;
  }) => Promise<boolean>;
  /**
   * macOS 26+ on-device dictation. Optional so web, non-Mac desktop,
   * and an older installed preload transparently retain local Whisper.
   */
  transcribeVoice?: (
    input: DesktopVoiceTranscriptionInput,
  ) => Promise<DesktopVoiceTranscriptionResult>;
  captureRemoteControlFrame: (
    input: DesktopRemoteControlCaptureInput,
  ) => Promise<DesktopRemoteControlFrame>;
  listRemoteControlCaptureSources: () => Promise<DesktopRemoteControlCaptureSources>;
  activateRemoteControlHost: () => Promise<void>;
  sendRemoteControlInput: (
    payload: DesktopRemoteControlInput,
  ) => Promise<DesktopRemoteControlInputResult>;
  resetRemoteControlInput: () => Promise<void>;
  /**
   * Presses the host's copy shortcut and reads back what it copied, for a
   * remote viewer's Copy. Undefined in older preloads.
   */
  copyRemoteControlSelection?: () => Promise<DesktopRemoteControlCopyResult>;
  /**
   * Whether an app on the host has captured the cursor. Mirrored into browser
   * pointer lock on the controller so mouse-look works and the two cursors do
   * not diverge.
   */
  readRemoteControlPointerLock: () => Promise<DesktopRemoteControlHostState>;
  startFileDrag: (path: string) => Promise<boolean>;
  /**
   * Absolute filesystem path for a File from a desktop drag-drop.
   * Empty string when Electron cannot map the File (web-only drops).
   */
  getPathForFile?: (file: File) => string;
  onMenuAction: (listener: (action: string) => void) => () => void;
  getWindowFullscreenState: () => boolean;
  onWindowFullscreenStateChange: (listener: (fullscreen: boolean) => void) => () => void;
  onIntentionalShutdown: (listener: () => void) => () => void;
  /**
   * Quit and reopen the app as an ordinary launch, so a database compaction
   * scheduled for the next start runs now. Undefined in older preloads.
   */
  relaunchForDatabaseCompaction?: () => Promise<void>;
  /** macOS permission status and first-run setup. Undefined in older preloads. */
  permissions?: DesktopPermissionsBridge;
  /**
   * Desktop-only preview surface. Present iff the renderer is hosted by the
   * Electron desktop build; web builds have `preview === undefined`.
   */
  preview?: DesktopPreviewBridge;
  /**
   * Desktop-only floating voice orb. `undefined` in web builds and under old
   * preloads, so every caller feature-detects.
   */
  orchestratorBubble?: DesktopOrchestratorBubbleBridge;
  /** Keeps the macOS menu bar item current. `undefined` in web builds and old preloads. */
  publishMenuBarStats?: (stats: DesktopMenuBarStats) => Promise<void>;
  /**
   * Tells the desktop app whether this page is connected to the server on this
   * computer, so it can reload a page that stays dead. `undefined` in web
   * builds and old preloads.
   */
  reportPrimaryConnection?: (phase: DesktopPrimaryConnectionPhase) => Promise<void>;
  /**
   * Host-level elevation (Windows UAC service, macOS Keychain/auth prompts) and
   * interactive passkey verification bridge. `undefined` in web builds and old preloads.
   */
  hostElevation?: DesktopHostElevationBridge;
}

/**
 * APIs bound to the local app shell, not to any particular backend environment.
 *
 * These capabilities describe the desktop/browser host that the user is
 * currently running: dialogs, external-link opening, context menus, and
 * app-level settings/config access. They must not be used as a proxy for
 * "whatever environment the user is targeting", because in a multi-environment
 * world the local shell and a selected backend environment are distinct
 * concepts.
 */
export interface LocalApi {
  dialogs: {
    pickFolder: (options?: PickFolderOptions) => Promise<string | null>;
    confirm: (message: string) => Promise<boolean>;
  };
  shell: {
    openExternal: (url: string) => Promise<void>;
  };
  contextMenu: {
    show: <T extends string>(
      items: readonly ContextMenuItem<T>[],
      position?: { x: number; y: number },
    ) => Promise<T | null>;
  };
  persistence: {
    getClientSettings: () => Promise<ClientSettings | null>;
    setClientSettings: (settings: ClientSettings) => Promise<void>;
  };
}

/**
 * APIs bound to a specific backend environment connection.
 *
 * These operations must always be routed with explicit environment context.
 * They represent remote stateful capabilities such as orchestration, terminal,
 * project, VCS, and provider operations. In multi-environment mode, each environment gets
 * its own instance of this surface, and callers should resolve it by
 * `environmentId` rather than reaching through the local desktop bridge.
 */
export interface EnvironmentApi {
  terminal: {
    open: (input: typeof TerminalOpenInput.Encoded) => Promise<TerminalSessionSnapshot>;
    attach: (
      input: typeof TerminalAttachInput.Encoded,
      callback: (event: TerminalAttachStreamEvent) => void,
      options?: {
        onResubscribe?: () => void;
      },
    ) => () => void;
    list: (input?: typeof TerminalListInput.Encoded) => Promise<TerminalListResult>;
    read: (input: typeof TerminalReadInput.Encoded) => Promise<TerminalSessionSnapshot>;
    write: (input: typeof TerminalWriteInput.Encoded) => Promise<void>;
    resize: (input: typeof TerminalResizeInput.Encoded) => Promise<void>;
    clear: (input: typeof TerminalClearInput.Encoded) => Promise<void>;
    restart: (input: typeof TerminalRestartInput.Encoded) => Promise<TerminalSessionSnapshot>;
    close: (input: typeof TerminalCloseInput.Encoded) => Promise<void>;
    onMetadata: (
      callback: (event: TerminalMetadataStreamEvent) => void,
      options?: {
        onResubscribe?: () => void;
      },
    ) => () => void;
  };
  projects: {
    listEntries: (input: ProjectListEntriesInput) => Promise<ProjectListEntriesResult>;
    readFile: (input: ProjectReadFileInput) => Promise<ProjectReadFileResult>;
    searchEntries: (input: ProjectSearchEntriesInput) => Promise<ProjectSearchEntriesResult>;
    writeFile: (input: ProjectWriteFileInput) => Promise<ProjectWriteFileResult>;
    createDirectory: (input: ProjectCreateDirectoryInput) => Promise<ProjectCreateDirectoryResult>;
    renameEntry: (input: ProjectRenameEntryInput) => Promise<ProjectRenameEntryResult>;
    deleteEntry: (input: ProjectDeleteEntryInput) => Promise<ProjectDeleteEntryResult>;
  };
  filesystem: {
    browse: (input: FilesystemBrowseInput) => Promise<FilesystemBrowseResult>;
  };
  assets: {
    createUrl: (input: AssetCreateUrlInput) => Promise<AssetCreateUrlResult>;
  };
  sourceControl: {
    lookupRepository: (
      input: SourceControlRepositoryLookupInput,
    ) => Promise<SourceControlRepositoryInfo>;
    cloneRepository: (
      input: SourceControlCloneRepositoryInput,
    ) => Promise<SourceControlCloneRepositoryResult>;
    publishRepository: (
      input: SourceControlPublishRepositoryInput,
    ) => Promise<SourceControlPublishRepositoryResult>;
  };
  vcs: {
    listRefs: (input: VcsListRefsInput) => Promise<VcsListRefsResult>;
    createWorktree: (input: VcsCreateWorktreeInput) => Promise<VcsCreateWorktreeResult>;
    removeWorktree: (input: VcsRemoveWorktreeInput) => Promise<void>;
    createRef: (input: VcsCreateRefInput) => Promise<VcsCreateRefResult>;
    switchRef: (input: VcsSwitchRefInput) => Promise<VcsSwitchRefResult>;
    init: (input: VcsInitInput) => Promise<void>;
    pull: (input: VcsPullInput) => Promise<VcsPullResult>;
    refreshStatus: (input: VcsStatusInput) => Promise<VcsStatusResult>;
    onStatus: (
      input: VcsStatusInput,
      callback: (status: VcsStatusResult) => void,
      options?: {
        onResubscribe?: () => void;
      },
    ) => () => void;
  };
  git: {
    resolvePullRequest: (input: GitPullRequestRefInput) => Promise<GitResolvePullRequestResult>;
    preparePullRequestThread: (
      input: GitPreparePullRequestThreadInput,
    ) => Promise<GitPreparePullRequestThreadResult>;
  };
  review: {
    getDiffPreview: (input: ReviewDiffPreviewInput) => Promise<ReviewDiffPreviewResult>;
  };
  orchestration: {
    dispatchCommand: (command: ClientOrchestrationCommand) => Promise<{ sequence: number }>;
    getTurnDiff: (input: OrchestrationGetTurnDiffInput) => Promise<OrchestrationGetTurnDiffResult>;
    getFullThreadDiff: (
      input: OrchestrationGetFullThreadDiffInput,
    ) => Promise<OrchestrationGetFullThreadDiffResult>;
    getArchivedShellSnapshot: () => Promise<OrchestrationShellSnapshot>;
    subscribeShell: (
      callback: (event: OrchestrationShellStreamItem) => void,
      options?: {
        onResubscribe?: () => void;
      },
    ) => () => void;
    subscribeThread: (
      input: OrchestrationSubscribeThreadInput,
      callback: (event: OrchestrationThreadStreamItem) => void,
      options?: {
        onResubscribe?: () => void;
      },
    ) => () => void;
  };
  preview: {
    open: (input: typeof PreviewOpenInput.Encoded) => Promise<PreviewSessionSnapshot>;
    navigate: (input: typeof PreviewNavigateInput.Encoded) => Promise<PreviewSessionSnapshot>;
    resize: (input: typeof PreviewResizeInput.Encoded) => Promise<PreviewSessionSnapshot>;
    refresh: (input: typeof PreviewRefreshInput.Encoded) => Promise<void>;
    close: (input: typeof PreviewCloseInput.Encoded) => Promise<PreviewCloseResult | undefined>;
    list: (input: typeof PreviewListInput.Encoded) => Promise<PreviewListResult>;
    reportStatus: (input: typeof PreviewReportStatusInput.Encoded) => Promise<void>;
    automation: {
      connect: (
        input: PreviewAutomationHost,
        callback: (event: PreviewAutomationStreamEvent) => void,
        options?: { onResubscribe?: () => void },
      ) => () => void;
      respond: (response: PreviewAutomationResponse) => Promise<void>;
      focusHost: (input: PreviewAutomationHostFocus) => Promise<void>;
    };
    onEvent: (
      callback: (event: PreviewEvent) => void,
      options?: { onResubscribe?: () => void },
    ) => () => void;
    subscribePorts: (
      callback: (servers: DiscoveredLocalServerList) => void,
      options?: { onResubscribe?: () => void },
    ) => () => void;
  };
}
