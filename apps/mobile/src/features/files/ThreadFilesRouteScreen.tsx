import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { useThreadUrlOpener } from "../preview/useThreadUrlOpener";
import { NativeHeaderToolbar, NativeStackScreenOptions } from "../../native/StackHeader";
import {
  StackActions,
  useNavigation,
  usePreventRemove,
  type StaticScreenProps,
} from "@react-navigation/native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, Platform, useColorScheme, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import {
  EnvironmentId,
  type ProjectListEntriesResult,
  type ProjectReadFileResult,
  ThreadId,
} from "@t3tools/contracts";

import type { MenuAction, NativeActionEvent } from "@react-native-menu/menu";
import { AndroidHeaderIconButton, AndroidScreenHeader } from "../../components/AndroidScreenHeader";
import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { ControlPillMenu } from "../../components/ControlPill";
import { EmptyState } from "../../components/EmptyState";
import { LoadingScreen } from "../../components/LoadingScreen";
import { resolveFileSelectionNavigationAction } from "../../lib/adaptive-navigation";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useThemeColor } from "../../lib/useThemeColor";
import { useAtomCommand } from "../../state/use-atom-command";
import { appendComposerDraftText, getComposerDraftSnapshot } from "../../state/use-composer-drafts";
import { useThreadSelection } from "../../state/use-thread-selection";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { useEnvironmentQuery } from "../../state/query";
import { projectEnvironment } from "../../state/projects";
import {
  useAdaptiveWorkspaceLayout,
  useAdaptiveWorkspacePaneRole,
  useRegisterWorkspaceInspector,
} from "../layout/AdaptiveWorkspaceLayout";
import { createNativeMailSearchToolbarItem } from "../layout/native-mail-search-toolbar";
import { WorkspaceSidebarToolbar } from "../layout/workspace-sidebar-toolbar";
import { ThreadRouteScreen } from "../threads/ThreadRouteScreen";
import { EditableSourceFileSurface } from "./EditableSourceFileSurface";
import {
  formatComposerFileMentionAppend,
  isWriteFileConflictFailure,
} from "./editableSourceHelpers";
import { FileMarkdownPreview } from "./FileMarkdownPreview";
import { FileTreeBrowser } from "./FileTreeBrowser";
import { preloadWorkspaceFileContents } from "./preload-workspace-file";
import { SourceFileSurface } from "./SourceFileSurface";
import { ThreadFileNavigatorPane } from "./thread-file-navigator-pane";
import { WorkspaceFileGlbPreview } from "./WorkspaceFileGlbPreview";
import { WorkspaceFileImagePreview } from "./WorkspaceFileImagePreview";
import { WorkspaceFileWebPreview } from "./WorkspaceFileWebPreview";
import {
  basename,
  isAudioPreviewFile,
  isBrowserPreviewFile,
  isExternalMediaPreviewFile,
  isImagePreviewFile,
  isMarkdownPreviewFile,
  isModelPreviewFile,
  isSvgImagePreviewFile,
} from "./filePath";
import { useWorkspaceFileAssetUrlState } from "./workspaceFileAssetUrl";

type FileViewMode = "preview" | "source";

function firstRouteParam(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) {
    return value[0] ?? null;
  }

  return value ?? null;
}

function normalizeRoutePath(value: string | string[] | undefined): string | null {
  const path = Array.isArray(value) ? value.join("/") : value;
  if (path === undefined || path.trim().length === 0) {
    return null;
  }
  return path;
}

function normalizeRouteLine(value: string | null): number | null {
  if (value === null) {
    return null;
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function defaultViewMode(path: string | null): FileViewMode {
  return path !== null &&
    (isBrowserPreviewFile(path) || isImagePreviewFile(path) || isModelPreviewFile(path))
    ? "preview"
    : "source";
}

function FileContent(props: {
  readonly onLinkPress: (href: string) => void;
  readonly activeMode: FileViewMode;
  readonly previewUri: string | null;
  readonly fileContents: string | null;
  readonly fileError: string | null;
  readonly relativePath: string;
  readonly initialLine: number | null;
  readonly truncated: boolean;
  readonly onRefresh?: () => Promise<void> | void;
  readonly onOpenExternalMedia?: () => void;
}) {
  const isMarkdown = isMarkdownPreviewFile(props.relativePath);
  const isBrowserFile = isBrowserPreviewFile(props.relativePath);
  const isImageFile = isImagePreviewFile(props.relativePath);
  const isModelFile = isModelPreviewFile(props.relativePath);

  if (isModelFile) {
    return (
      <WorkspaceFileGlbPreview
        key={props.relativePath}
        uri={props.previewUri}
        fileName={basename(props.relativePath)}
        onRefresh={props.onRefresh}
      />
    );
  }

  if (isExternalMediaPreviewFile(props.relativePath)) {
    const isAudio = isAudioPreviewFile(props.relativePath);
    if (props.previewUri === null) {
      return (
        <View className="flex-1 items-center justify-center gap-3 bg-sheet px-6">
          <ActivityIndicator />
          <Text className="text-center text-sm text-foreground-muted">Loading file...</Text>
        </View>
      );
    }
    return (
      <View className="flex-1 items-center justify-center bg-sheet px-6">
        <EmptyState
          title={basename(props.relativePath)}
          detail={
            isAudio
              ? "This audio file plays in your system player."
              : "This video opens in your system player."
          }
          actionLabel={isAudio ? "Play audio" : "Play video"}
          onAction={props.onOpenExternalMedia}
        />
      </View>
    );
  }

  if (props.activeMode === "preview" && isImageFile) {
    if (isSvgImagePreviewFile(props.relativePath)) {
      return <WorkspaceFileWebPreview uri={props.previewUri} />;
    }
    return (
      <WorkspaceFileImagePreview
        accessibilityLabel={basename(props.relativePath)}
        uri={props.previewUri}
      />
    );
  }

  if (props.activeMode === "preview" && isBrowserFile) {
    return <WorkspaceFileWebPreview uri={props.previewUri} />;
  }

  if (props.fileError && props.fileContents === null) {
    return (
      <View className="flex-1 items-center justify-center bg-sheet px-6">
        <EmptyState title="File unavailable" detail={props.fileError} />
      </View>
    );
  }

  if (props.fileContents === null) {
    return (
      <View className="flex-1 items-center justify-center gap-3 bg-sheet px-6">
        <ActivityIndicator />
        <Text className="text-center text-sm text-foreground-muted">Loading file...</Text>
      </View>
    );
  }

  return (
    <View className="flex-1 bg-sheet">
      {props.truncated ? (
        <View className="border-b border-amber-200 bg-amber-50 px-4 py-2 dark:border-amber-900/60 dark:bg-amber-950/40">
          <Text className="text-2xs font-t3-bold uppercase text-amber-700 dark:text-amber-300">
            Partial file
          </Text>
          <Text className="text-xs leading-snug text-amber-800 dark:text-amber-200">
            Preview limited to the first 1 MB of a truncated file.
          </Text>
        </View>
      ) : null}
      {props.activeMode === "preview" && isMarkdown ? (
        <FileMarkdownPreview
          markdown={props.fileContents}
          onRefresh={props.onRefresh}
          onLinkPress={props.onLinkPress}
        />
      ) : (
        <SourceFileSurface
          contents={props.fileContents}
          path={props.relativePath}
          initialLine={props.initialLine}
          onRefresh={props.onRefresh}
        />
      )}
    </View>
  );
}

type ThreadFilesRouteScreenProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId: string;
}>;

type ThreadFileRouteScreenProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId: string;
  readonly path: string[];
  readonly line?: string;
}>;

function useThreadFilesWorkspace(params: {
  readonly environmentId?: string | string[];
  readonly threadId?: string | string[];
}) {
  const routeEnvironmentId = firstRouteParam(params.environmentId);
  const routeThreadId = firstRouteParam(params.threadId);
  const { selectedThread, selectedThreadProject } = useThreadSelection();
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const environmentId =
    routeEnvironmentId !== null
      ? EnvironmentId.make(routeEnvironmentId)
      : (selectedThread?.environmentId ?? null);
  const threadId = routeThreadId !== null ? ThreadId.make(routeThreadId) : null;
  const project = selectedThreadProject as {
    readonly title?: string;
    readonly workspaceRoot?: string;
  } | null;

  return {
    cwd: selectedThreadCwd ?? project?.workspaceRoot ?? null,
    environmentId,
    projectName: project?.title ?? "Files",
    selectedThread,
    threadId,
  };
}

function FilesUnavailable() {
  return (
    <View className="flex-1 items-center justify-center bg-sheet px-6">
      <NativeStackScreenOptions options={{ title: "Files" }} />
      <EmptyState
        title="Files unavailable"
        detail="This thread does not have an active workspace path."
      />
    </View>
  );
}

function FilesToolbarBottomFade() {
  const sheetColor = String(useThemeColor("--color-sheet"));

  if (process.env.EXPO_OS !== "ios") {
    return null;
  }

  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="absolute inset-x-0 bottom-0 z-[1] h-28"
    >
      <Svg width="100%" height="100%">
        <Defs>
          <LinearGradient id="files-toolbar-bottom-fade" x1="0%" x2="0%" y1="0%" y2="100%">
            <Stop offset="0%" stopColor={sheetColor} stopOpacity={0} />
            <Stop offset="58%" stopColor={sheetColor} stopOpacity={0.72} />
            <Stop offset="100%" stopColor={sheetColor} stopOpacity={0.96} />
          </LinearGradient>
        </Defs>
        <Rect width="100%" height="100%" fill="url(#files-toolbar-bottom-fade)" />
      </Svg>
    </View>
  );
}

export function ThreadFilesTreeScreen(props: ThreadFilesRouteScreenProps) {
  useAdaptiveWorkspacePaneRole("inspector");
  const navigation = useNavigation();
  const { fileInspector, layout, panes, showAuxiliaryPane, togglePrimarySidebar } =
    useAdaptiveWorkspaceLayout();
  const [searchQuery, setSearchQuery] = useState("");
  const colorScheme = useColorScheme();
  const isAndroid = Platform.OS === "android";
  const highlightTheme = colorScheme === "dark" ? "dark" : "light";
  const iconColor = String(useThemeColor("--color-icon-muted"));
  const { cwd, environmentId, projectName, selectedThread, threadId } = useThreadFilesWorkspace(
    props.route.params,
  );
  const revealedInspectorRef = useRef(false);
  const entriesQuery = useEnvironmentQuery(
    environmentId !== null && cwd !== null && !fileInspector.supported
      ? projectEnvironment.listEntries({
          environmentId,
          input: { cwd },
        })
      : null,
  );
  const entriesData = entriesQuery.data as ProjectListEntriesResult | null;
  const handleReturnToThread = useCallback(() => {
    if (navigation.canGoBack()) {
      navigation.goBack();
      return;
    }
    if (environmentId !== null && threadId !== null) {
      navigation.dispatch(
        StackActions.replace("Thread", {
          environmentId: String(environmentId),
          threadId: String(threadId),
        }),
      );
    }
  }, [environmentId, navigation, threadId]);

  const handleSelectFile = useCallback(
    (path: string) => {
      if (environmentId === null || threadId === null) {
        return;
      }
      const params = {
        environmentId: String(environmentId),
        threadId: String(threadId),
        path: path.split("/").filter((segment) => segment.length > 0),
      };
      const navigationAction = resolveFileSelectionNavigationAction({
        hasPersistentFileInspector: fileInspector.supported,
      });
      if (navigationAction === "replace") {
        navigation.dispatch(StackActions.replace("ThreadFile", params));
        return;
      }
      navigation.navigate("ThreadFile", params);
    },
    [environmentId, fileInspector.supported, navigation, threadId],
  );
  const renderInspector = useCallback(
    (headerInset: number) =>
      environmentId !== null && cwd !== null ? (
        <ThreadFileNavigatorPane
          cwd={cwd}
          environmentId={environmentId}
          headerInset={headerInset}
          projectName={projectName}
          selectedPath={null}
          onSelectFile={handleSelectFile}
        />
      ) : null,
    [cwd, environmentId, handleSelectFile, projectName],
  );
  const handlePreviewFile = useCallback(
    (relativePath: string) => {
      if (environmentId === null || cwd === null) {
        return;
      }
      preloadWorkspaceFileContents({
        cwd,
        environmentId,
        relativePath,
        theme: highlightTheme,
      });
    },
    [cwd, environmentId, highlightTheme],
  );
  useEffect(() => {
    if (fileInspector.supported && cwd !== null && !revealedInspectorRef.current) {
      revealedInspectorRef.current = true;
      showAuxiliaryPane("inspector");
    }
  }, [cwd, fileInspector.supported, showAuxiliaryPane]);

  if (selectedThread === null || environmentId === null || threadId === null) {
    if (fileInspector.supported) {
      return (
        <ThreadRouteScreen
          onReturnToThread={handleReturnToThread}
          renderInspector={renderInspector}
          route={props.route}
        />
      );
    }
    return <LoadingScreen message="Opening files..." messagePlacement="above-spinner" />;
  }

  if (cwd === null) {
    return <FilesUnavailable />;
  }

  if (fileInspector.supported) {
    return (
      <ThreadRouteScreen
        onReturnToThread={handleReturnToThread}
        renderInspector={renderInspector}
        route={props.route}
      />
    );
  }

  const usesCompactMailToolbar = Platform.OS === "ios" && !layout.usesSplitView;

  return (
    <>
      {/* Static header config (glass preset, title, contentStyle) lives in Stack.tsx.
          Only genuinely dynamic options are set here. */}
      <NativeStackScreenOptions
        options={{
          headerShown: !isAndroid,
          unstable_headerSubtitle:
            Platform.OS === "ios" && projectName.length > 0 ? projectName : undefined,
          // No refresh button: the list already supports pull-to-refresh.
          unstable_headerToolbarItems: usesCompactMailToolbar
            ? () => [
                createNativeMailSearchToolbarItem({
                  onSearchTextChange: setSearchQuery,
                  placeholder: "Search files",
                  searchTextChangeId: "files-search-text",
                }),
              ]
            : undefined,
          headerSearchBarOptions: usesCompactMailToolbar
            ? undefined
            : {
                allowToolbarIntegration: true,
                autoCapitalize: "none",
                hideNavigationBar: false,
                placeholder: "Search files",
                onChangeText: (event) => {
                  setSearchQuery(event.nativeEvent.text);
                },
                onCancelButtonPress: () => {
                  setSearchQuery("");
                },
              },
        }}
      />
      {isAndroid ? (
        <>
          <AndroidScreenHeader
            title="Files"
            subtitle={projectName}
            onBack={handleReturnToThread}
            actions={[
              {
                accessibilityLabel: "Refresh files",
                icon: "arrow.clockwise",
                onPress: entriesQuery.refresh,
              },
            ]}
          />
          <View className="flex-row items-center gap-2 border-b border-border px-3 py-2">
            <SymbolView name="magnifyingglass" size={17} tintColor={iconColor} type="monochrome" />
            <TextInput
              accessibilityLabel="Search files"
              autoCapitalize="none"
              autoCorrect={false}
              className="min-h-10 flex-1 rounded-xl py-2 text-sm"
              placeholder="Search files"
              value={searchQuery}
              onChangeText={setSearchQuery}
            />
          </View>
        </>
      ) : (
        <>
          {layout.usesSplitView ? (
            <NativeHeaderToolbar placement="left">
              <NativeHeaderToolbar.Button
                accessibilityLabel={panes.primarySidebarVisible ? "Maximize files" : "Show threads"}
                icon={
                  panes.primarySidebarVisible
                    ? "arrow.up.left.and.arrow.down.right"
                    : "sidebar.left"
                }
                onPress={togglePrimarySidebar}
                separateBackground
              />
            </NativeHeaderToolbar>
          ) : null}
          {usesCompactMailToolbar ? null : (
            <NativeHeaderToolbar placement="bottom">
              <NativeHeaderToolbar.SearchBarSlot />
            </NativeHeaderToolbar>
          )}
        </>
      )}
      <FileTreeBrowser
        entries={entriesData?.entries ?? []}
        error={entriesQuery.error}
        isPending={entriesQuery.isPending}
        searchQuery={searchQuery}
        selectedPath={null}
        onPreviewFile={handlePreviewFile}
        onRefresh={entriesQuery.refresh}
        onSelectFile={handleSelectFile}
      />
      <FilesToolbarBottomFade />
    </>
  );
}

export function ThreadFileScreen(props: ThreadFileRouteScreenProps) {
  useAdaptiveWorkspacePaneRole("inspector");
  const navigation = useNavigation();
  const { fileInspector, panes, toggleAuxiliaryPane } = useAdaptiveWorkspaceLayout();
  const iconColor = useThemeColor("--color-icon");
  const params = props.route.params;
  const relativePath = normalizeRoutePath(params.path);
  const targetLine = normalizeRouteLine(firstRouteParam(params.line));
  const { cwd, environmentId, projectName, selectedThread, threadId } = useThreadFilesWorkspace(
    props.route.params,
  );
  const openThreadUrl = useThreadUrlOpener(environmentId, threadId);
  const [modeOverride, setModeOverride] = useState<{
    readonly path: string;
    readonly mode: FileViewMode;
  } | null>(null);
  const [previewRevision, setPreviewRevision] = useState(0);
  const isBrowserFile = relativePath !== null && isBrowserPreviewFile(relativePath);
  const isImageFile = relativePath !== null && isImagePreviewFile(relativePath);
  const isModelFile = relativePath !== null && isModelPreviewFile(relativePath);
  const isExternalMediaFile = relativePath !== null && isExternalMediaPreviewFile(relativePath);
  const canPreview =
    relativePath !== null &&
    (isMarkdownPreviewFile(relativePath) || isBrowserFile || isImageFile || isModelFile);
  const activeMode =
    relativePath !== null && modeOverride?.path === relativePath
      ? modeOverride.mode
      : defaultViewMode(relativePath);
  const resolvedActiveMode = canPreview ? activeMode : "source";
  const assetPreviewPath =
    isBrowserFile || isImageFile || isModelFile || isExternalMediaFile ? relativePath : null;
  const { uri: assetPreviewUri, refresh: refreshAssetPreviewUri } = useWorkspaceFileAssetUrlState({
    cwd,
    environmentId,
    relativePath: assetPreviewPath,
    threadId,
  });
  const previewUri =
    assetPreviewUri === null || previewRevision === 0
      ? assetPreviewUri
      : `${assetPreviewUri}${assetPreviewUri.includes("?") ? "&" : "?"}revision=${previewRevision}`;
  const needsFileContents =
    relativePath !== null &&
    !isExternalMediaFile &&
    !isModelFile &&
    (resolvedActiveMode === "source" || isMarkdownPreviewFile(relativePath));
  const fileQuery = useEnvironmentQuery(
    environmentId !== null && cwd !== null && relativePath !== null && needsFileContents
      ? projectEnvironment.readFile({
          environmentId,
          input: { cwd, relativePath },
        })
      : null,
  );
  const fileData = fileQuery.data as ProjectReadFileResult | null;
  const writeFileCommand = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const isAndroid = Platform.OS === "android";
  const [editSession, setEditSession] = useState<{
    readonly path: string;
    readonly draft: string;
    readonly baseContents: string;
    readonly expectedMtimeMs?: number | undefined;
  } | null>(null);
  // Defer confirmed discard navigation until editSession=null commits so
  // usePreventRemove has disabled interception before the action dispatches.
  const [pendingPostDiscardNavigation, setPendingPostDiscardNavigation] = useState<
    (() => void) | null
  >(null);
  // Hold the freshly saved snapshot until the async readFile refresh catches up
  // so SourceFileSurface never flashes stale pre-save text or re-edits stale mtime.
  const [savedOverride, setSavedOverride] = useState<{
    readonly path: string;
    readonly contents: string;
    readonly mtimeMs?: number | undefined;
  } | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  useEffect(() => {
    if (!savedOverride || !fileData || savedOverride.path !== relativePath) {
      return;
    }
    const diskCaughtUp =
      (fileData.mtimeMs !== undefined &&
        savedOverride.mtimeMs !== undefined &&
        fileData.mtimeMs >= savedOverride.mtimeMs) ||
      fileData.contents === savedOverride.contents;
    if (diskCaughtUp) {
      setSavedOverride(null);
    }
  }, [fileData, relativePath, savedOverride]);

  const activeSavedOverride =
    savedOverride !== null && relativePath !== null && savedOverride.path === relativePath
      ? savedOverride
      : null;
  const effectiveFileContents = activeSavedOverride?.contents ?? fileData?.contents ?? null;
  const effectiveMtimeMs = activeSavedOverride?.mtimeMs ?? fileData?.mtimeMs;

  const activeEditSession =
    editSession !== null && relativePath !== null && editSession.path === relativePath
      ? editSession
      : null;
  const isEditing = activeEditSession !== null;
  const isEditDirty =
    activeEditSession !== null && activeEditSession.draft !== activeEditSession.baseContents;
  const canEditFile =
    relativePath !== null &&
    !isImageFile &&
    !isModelFile &&
    !isExternalMediaFile &&
    effectiveFileContents !== null &&
    fileData !== null &&
    !fileData.truncated;

  useEffect(() => {
    if (pendingPostDiscardNavigation === null || isEditDirty) {
      return;
    }
    const run = pendingPostDiscardNavigation;
    setPendingPostDiscardNavigation(null);
    run();
  }, [isEditDirty, pendingPostDiscardNavigation]);

  const confirmDiscardIfDirty = useCallback(
    (onProceed: () => void) => {
      if (!isEditDirty) {
        setEditSession(null);
        setEditError(null);
        onProceed();
        return;
      }
      Alert.alert("Discard unsaved changes?", "Your edits to this file have not been saved yet.", [
        { text: "Keep Editing", style: "cancel" },
        {
          text: "Discard",
          style: "destructive",
          onPress: () => {
            setEditSession(null);
            setEditError(null);
            setPendingPostDiscardNavigation(() => onProceed);
          },
        },
      ]);
    },
    [isEditDirty],
  );

  usePreventRemove(isEditDirty && !savingEdit, ({ data }) => {
    Alert.alert("Discard unsaved changes?", "Your edits to this file have not been saved yet.", [
      { text: "Keep Editing", style: "cancel" },
      {
        text: "Discard",
        style: "destructive",
        onPress: () => {
          setEditSession(null);
          setEditError(null);
          setPendingPostDiscardNavigation(() => () => navigation.dispatch(data.action));
        },
      },
    ]);
  });

  const handleStartEdit = useCallback(() => {
    if (!relativePath || effectiveFileContents === null || !fileData || fileData.truncated) return;
    setEditError(null);
    setModeOverride({ path: relativePath, mode: "source" });
    setEditSession({
      path: relativePath,
      draft: effectiveFileContents,
      baseContents: effectiveFileContents,
      ...(effectiveMtimeMs !== undefined ? { expectedMtimeMs: effectiveMtimeMs } : {}),
    });
  }, [effectiveFileContents, effectiveMtimeMs, fileData, relativePath]);

  const handleCancelEdit = useCallback(() => {
    if (!activeEditSession) return;
    confirmDiscardIfDirty(() => undefined);
  }, [activeEditSession, confirmDiscardIfDirty]);

  const commitWriteFile = useCallback(
    async (contentsToWrite: string, forceOverwrite: boolean) => {
      if (!environmentId || !cwd || !relativePath || !activeEditSession) return;
      setSavingEdit(true);
      setEditError(null);
      const result = await writeFileCommand({
        environmentId,
        input: {
          cwd,
          relativePath,
          contents: contentsToWrite,
          ...(!forceOverwrite && activeEditSession.expectedMtimeMs !== undefined
            ? { expectedMtimeMs: activeEditSession.expectedMtimeMs }
            : {}),
        },
      });
      setSavingEdit(false);
      if (result._tag === "Success") {
        setSavedOverride({
          path: relativePath,
          contents: contentsToWrite,
          ...(result.value.mtimeMs !== undefined ? { mtimeMs: result.value.mtimeMs } : {}),
        });
        setEditSession(null);
        setEditError(null);
        fileQuery.refresh();
        return;
      }
      const cause: unknown = squashAtomCommandFailure(result);
      if (!forceOverwrite && isWriteFileConflictFailure(cause)) {
        Alert.alert(
          "File changed on disk",
          "This file was modified outside this editor since you opened it.",
          [
            {
              text: "Reload from disk",
              onPress: () => {
                setSavedOverride(null);
                setEditSession(null);
                setEditError(null);
                fileQuery.refresh();
              },
            },
            {
              text: "Overwrite disk",
              style: "destructive",
              onPress: () => {
                void commitWriteFile(contentsToWrite, true);
              },
            },
            { text: "Cancel", style: "cancel" },
          ],
        );
        return;
      }
      setEditError(cause instanceof Error ? cause.message : "Failed to save file.");
    },
    [activeEditSession, cwd, environmentId, fileQuery, relativePath, writeFileCommand],
  );

  const handleSaveEdit = useCallback(() => {
    if (!activeEditSession || savingEdit) return;
    void commitWriteFile(activeEditSession.draft, false);
  }, [activeEditSession, commitWriteFile, savingEdit]);

  const handleMentionInChat = useCallback(() => {
    if (!environmentId || !threadId || !relativePath) return;
    const draftKey = scopedThreadKey(scopeThreadRef(environmentId, threadId));
    const existingText = getComposerDraftSnapshot(draftKey).text;
    appendComposerDraftText(
      draftKey,
      formatComposerFileMentionAppend(existingText, serializeComposerFileLink(relativePath)),
    );
    navigation.navigate("Thread", {
      environmentId: String(environmentId),
      threadId: String(threadId),
    });
  }, [environmentId, navigation, relativePath, threadId]);

  const handleSelectFile = useCallback(
    (path: string) => {
      confirmDiscardIfDirty(() => {
        navigation.navigate("ThreadFile", {
          environmentId: String(environmentId),
          threadId: String(threadId),
          path: path.split("/").filter(Boolean),
        });
      });
    },
    [confirmDiscardIfDirty, environmentId, navigation, threadId],
  );

  const handleAndroidBack = useCallback(() => {
    // Dispatch directly so usePreventRemove is the single prompt owner when dirty.
    if (navigation.canGoBack()) {
      navigation.goBack();
      return;
    }
    if (environmentId !== null && threadId !== null) {
      navigation.navigate("Thread", {
        environmentId: String(environmentId),
        threadId: String(threadId),
      });
    }
  }, [environmentId, navigation, threadId]);

  const androidMenuActions = useMemo<MenuAction[]>(() => {
    const actions: MenuAction[] = [];
    if (canEditFile) {
      actions.push({ id: "edit", title: "Edit file" });
    }
    if (relativePath !== null) {
      actions.push({ id: "mention", title: "Mention in chat" });
    }
    if (canPreview && !isImageFile && !isExternalMediaFile && !isModelFile) {
      actions.push({
        id: resolvedActiveMode === "preview" ? "mode-source" : "mode-preview",
        title: resolvedActiveMode === "preview" ? "View source" : "View preview",
      });
    }
    if (relativePath !== null) {
      actions.push({ id: "copy-path", title: "Copy path" });
    }
    if (isBrowserFile && typeof assetPreviewUri === "string") {
      actions.push({ id: "open-external", title: "Open in browser" });
    }
    if (isExternalMediaFile && typeof assetPreviewUri === "string") {
      actions.push({ id: "open-external", title: "Open in player" });
    }
    if (resolvedActiveMode === "preview" && (isBrowserFile || isImageFile || isModelFile)) {
      actions.push({ id: "refresh", title: "Refresh" });
    }
    return actions;
  }, [
    assetPreviewUri,
    canEditFile,
    canPreview,
    isBrowserFile,
    isExternalMediaFile,
    isImageFile,
    isModelFile,
    relativePath,
    resolvedActiveMode,
  ]);

  const handleAndroidMenuAction = useCallback(
    ({ nativeEvent }: NativeActionEvent) => {
      if (!relativePath) return;
      switch (nativeEvent.event) {
        case "edit":
          handleStartEdit();
          break;
        case "mention":
          handleMentionInChat();
          break;
        case "mode-preview":
          setModeOverride({ path: relativePath, mode: "preview" });
          break;
        case "mode-source":
          setModeOverride({ path: relativePath, mode: "source" });
          break;
        case "copy-path":
          void copyTextWithHaptic(relativePath);
          break;
        case "open-external":
          if (typeof assetPreviewUri === "string") {
            void tryOpenExternalUrl(assetPreviewUri, "file-preview");
          }
          break;
        case "refresh":
          refreshAssetPreviewUri();
          setPreviewRevision((current) => current + 1);
          break;
      }
    },
    [assetPreviewUri, handleMentionInChat, handleStartEdit, refreshAssetPreviewUri, relativePath],
  );
  const renderInspector = useCallback(
    (headerInset: number) =>
      fileInspector.supported && environmentId !== null && cwd !== null ? (
        <ThreadFileNavigatorPane
          cwd={cwd}
          environmentId={environmentId}
          headerInset={headerInset}
          projectName={projectName}
          selectedPath={relativePath}
          onSelectFile={handleSelectFile}
        />
      ) : undefined,
    [cwd, environmentId, fileInspector.supported, handleSelectFile, projectName, relativePath],
  );
  // The workspace inspector column spans the full window height. On iOS the
  // pane brings its own nested native header; elsewhere it pads itself below
  // the top inset.
  const safeAreaInsets = useSafeAreaInsets();
  const inspectorHeaderInset = Platform.OS === "ios" ? 0 : safeAreaInsets.top;
  // Hand the file navigator to the workspace so it renders beside the
  // navigator, outside this screen's native header.
  const renderWorkspaceInspector = useCallback(
    () => renderInspector(inspectorHeaderInset),
    [inspectorHeaderInset, renderInspector],
  );
  useRegisterWorkspaceInspector(fileInspector.supported ? renderWorkspaceInspector : undefined);

  if (selectedThread === null || environmentId === null || threadId === null) {
    return <LoadingScreen message="Opening file..." messagePlacement="above-spinner" />;
  }

  if (cwd === null) {
    return <FilesUnavailable />;
  }

  if (relativePath === null) {
    return (
      <View className="flex-1 items-center justify-center bg-sheet px-6">
        <NativeStackScreenOptions options={{ title: "Files" }} />
        <EmptyState title="File unavailable" detail="This file path is invalid." />
      </View>
    );
  }

  const parentDir = relativePath.split("/").slice(0, -1).join("/");
  const headerSubtitle = [projectName, parentDir].filter(Boolean).join(" · ");

  return (
    <View className="flex-1 bg-sheet">
      <NativeStackScreenOptions
        options={
          isAndroid
            ? { headerShown: false }
            : {
                // Static header config lives in Stack.tsx (SOLID_HEADER_OPTIONS: solid
                // sheet-colored header — this route's content scrolls internally, so
                // there is nothing for glass to sample). Only dynamic values here.
                headerTintColor: iconColor,
                headerTitle: basename(relativePath),
                title: basename(relativePath),
                unstable_headerSubtitle:
                  Platform.OS === "ios" && headerSubtitle.length > 0 ? headerSubtitle : undefined,
              }
        }
      />
      {isAndroid ? (
        <AndroidScreenHeader
          title={basename(relativePath)}
          subtitle={headerSubtitle || undefined}
          onBack={handleAndroidBack}
          actions={
            isEditing
              ? [
                  {
                    accessibilityLabel: "Cancel editing",
                    disabled: savingEdit,
                    icon: "xmark",
                    onPress: handleCancelEdit,
                  },
                  {
                    accessibilityLabel: "Save file",
                    disabled: !isEditDirty || savingEdit,
                    icon: "checkmark",
                    onPress: handleSaveEdit,
                  },
                ]
              : canEditFile
                ? [
                    {
                      accessibilityLabel: "Edit file",
                      icon: "square.and.pencil",
                      onPress: handleStartEdit,
                    },
                  ]
                : undefined
          }
          trailing={
            !isEditing && androidMenuActions.length > 0 ? (
              <ControlPillMenu
                actions={androidMenuActions}
                isAnchoredToRight
                onPressAction={handleAndroidMenuAction}
              >
                <AndroidHeaderIconButton accessibilityLabel="File actions" icon="ellipsis.circle" />
              </ControlPillMenu>
            ) : undefined
          }
        />
      ) : null}
      <WorkspaceSidebarToolbar>
        {fileInspector.supported ? (
          <NativeHeaderToolbar.Button
            accessibilityLabel="Return to chat"
            icon="chevron.left"
            onPress={() => {
              // Dispatch directly so usePreventRemove owns any unsaved-edit prompt.
              navigation.dispatch(
                StackActions.replace("Thread", {
                  environmentId: String(environmentId),
                  threadId: String(threadId),
                }),
              );
            }}
          />
        ) : null}
      </WorkspaceSidebarToolbar>
      {/* Keep every toolbar button/menu as a direct child (no React Fragments):
          StackHeader.collectToolbarItems inspects direct children without flattening Fragments. */}
      <NativeHeaderToolbar placement="right">
        {isEditing ? (
          <NativeHeaderToolbar.Button
            accessibilityLabel="Cancel editing"
            disabled={savingEdit}
            icon="xmark"
            onPress={handleCancelEdit}
            separateBackground
          />
        ) : null}
        {isEditing ? (
          <NativeHeaderToolbar.Button
            accessibilityLabel="Save file"
            disabled={!isEditDirty || savingEdit}
            icon="checkmark"
            onPress={handleSaveEdit}
            separateBackground
          />
        ) : null}
        {!isEditing && canEditFile ? (
          <NativeHeaderToolbar.Button
            accessibilityLabel="Edit file"
            icon="square.and.pencil"
            onPress={handleStartEdit}
            separateBackground
          />
        ) : null}
        {!isEditing && fileInspector.supported ? (
          <NativeHeaderToolbar.Button
            accessibilityLabel={
              panes.auxiliaryPaneVisible ? "Hide file navigator" : "Show file navigator"
            }
            icon="sidebar.right"
            onPress={toggleAuxiliaryPane}
            separateBackground
          />
        ) : null}
        {!isEditing ? (
          <NativeHeaderToolbar.Menu accessibilityLabel="File actions" icon="ellipsis">
            {canEditFile ? (
              <NativeHeaderToolbar.MenuAction icon="square.and.pencil" onPress={handleStartEdit}>
                Edit file
              </NativeHeaderToolbar.MenuAction>
            ) : null}
            <NativeHeaderToolbar.MenuAction icon="text.bubble" onPress={handleMentionInChat}>
              Mention in chat
            </NativeHeaderToolbar.MenuAction>
            {canPreview && !isImageFile && !isExternalMediaFile && !isModelFile ? (
              <NativeHeaderToolbar.Menu inline>
                <NativeHeaderToolbar.MenuAction
                  icon="eye"
                  isOn={resolvedActiveMode === "preview"}
                  onPress={() => setModeOverride({ path: relativePath, mode: "preview" })}
                >
                  Preview
                </NativeHeaderToolbar.MenuAction>
                <NativeHeaderToolbar.MenuAction
                  icon="doc.text"
                  isOn={resolvedActiveMode === "source"}
                  onPress={() => setModeOverride({ path: relativePath, mode: "source" })}
                >
                  Source
                </NativeHeaderToolbar.MenuAction>
              </NativeHeaderToolbar.Menu>
            ) : null}
            <NativeHeaderToolbar.MenuAction
              icon="doc.on.doc"
              onPress={() => copyTextWithHaptic(relativePath)}
            >
              Copy path
            </NativeHeaderToolbar.MenuAction>
            {isBrowserFile && typeof assetPreviewUri === "string" ? (
              <NativeHeaderToolbar.MenuAction
                icon="safari"
                onPress={() => {
                  void tryOpenExternalUrl(assetPreviewUri, "file-preview");
                }}
              >
                Open in Safari
              </NativeHeaderToolbar.MenuAction>
            ) : null}
            {isExternalMediaFile && typeof assetPreviewUri === "string" ? (
              <NativeHeaderToolbar.MenuAction
                icon="play.fill"
                onPress={() => {
                  void tryOpenExternalUrl(assetPreviewUri, "file-preview");
                }}
              >
                Open in player
              </NativeHeaderToolbar.MenuAction>
            ) : null}
            {resolvedActiveMode === "preview" && (isBrowserFile || isImageFile || isModelFile) ? (
              <NativeHeaderToolbar.MenuAction
                icon="arrow.clockwise"
                onPress={() => {
                  refreshAssetPreviewUri();
                  setPreviewRevision((current) => current + 1);
                }}
              >
                Refresh
              </NativeHeaderToolbar.MenuAction>
            ) : null}
          </NativeHeaderToolbar.Menu>
        ) : null}
      </NativeHeaderToolbar>
      {activeEditSession !== null ? (
        <EditableSourceFileSurface
          value={activeEditSession.draft}
          dirty={isEditDirty}
          saving={savingEdit}
          errorMessage={editError}
          onChangeText={(nextText) =>
            setEditSession((curr) =>
              curr && curr.path === relativePath ? { ...curr, draft: nextText } : curr,
            )
          }
        />
      ) : (
        <FileContent
          onLinkPress={openThreadUrl}
          activeMode={resolvedActiveMode}
          previewUri={previewUri}
          fileContents={effectiveFileContents}
          fileError={fileQuery.error}
          initialLine={targetLine}
          relativePath={relativePath}
          truncated={fileData?.truncated ?? false}
          onRefresh={
            isModelFile
              ? () => {
                  refreshAssetPreviewUri();
                  setPreviewRevision((current) => current + 1);
                }
              : () => {
                  setSavedOverride(null);
                  fileQuery.refresh();
                }
          }
          {...(typeof previewUri === "string"
            ? {
                onOpenExternalMedia: () => {
                  void tryOpenExternalUrl(previewUri, "file-preview");
                },
              }
            : {})}
        />
      )}
    </View>
  );
}
