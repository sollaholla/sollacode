import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ProjectReadFileResult } from "@t3tools/contracts";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import type { MenuAction, NativeActionEvent } from "@react-native-menu/menu";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useCallback, useMemo, useState } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AndroidHeaderIconButton, AndroidScreenHeader } from "../../components/AndroidScreenHeader";
import { ControlPillMenu } from "../../components/ControlPill";
import { EmptyState } from "../../components/EmptyState";
import { LoadingScreen } from "../../components/LoadingScreen";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useThemeColor } from "../../lib/useThemeColor";
import { NativeHeaderToolbar, NativeStackScreenOptions } from "../../native/StackHeader";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { appendComposerDraftText, getComposerDraftSnapshot } from "../../state/use-composer-drafts";
import {
  useAdaptiveWorkspaceLayout,
  useAdaptiveWorkspacePaneRole,
  useRegisterWorkspaceInspector,
} from "../layout/AdaptiveWorkspaceLayout";
import { WorkspaceSidebarToolbar } from "../layout/workspace-sidebar-toolbar";
import { useThreadUrlOpener } from "../preview/useThreadUrlOpener";
import { EditableSourceFileSurface } from "./EditableSourceFileSurface";
import { formatComposerFileMentionAppend } from "./editableSourceHelpers";
import {
  basename,
  isBrowserPreviewFile,
  isExternalMediaPreviewFile,
  isImagePreviewFile,
  isMarkdownPreviewFile,
  isModelPreviewFile,
} from "./filePath";
import { ThreadFileNavigatorPane } from "./thread-file-navigator-pane";
import {
  defaultViewMode,
  FileContent,
  FilesUnavailable,
  type FileViewMode,
} from "./ThreadFileContent";
import {
  firstRouteParam,
  normalizeRouteLine,
  normalizeRoutePath,
  useThreadFilesWorkspace,
} from "./threadFilesWorkspace";
import { useThreadFileEditing } from "./useThreadFileEditing";
import { useWorkspaceFileAssetUrlState } from "./workspaceFileAssetUrl";

type ThreadFileRouteScreenProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId: string;
  readonly path: string[];
  readonly line?: string;
}>;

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
  const isAndroid = Platform.OS === "android";

  const handleEnterSourceMode = useCallback((path: string) => {
    setModeOverride({ path, mode: "source" });
  }, []);

  const {
    activeEditSession,
    canEditFile,
    clearSavedOverride,
    confirmDiscardIfDirty,
    editError,
    effectiveFileContents,
    handleCancelEdit,
    handleSaveEdit,
    handleStartEdit,
    isEditDirty,
    isEditing,
    savingEdit,
    updateDraftText,
  } = useThreadFileEditing({
    cwd,
    environmentId,
    fileData,
    isBinaryPreviewFile: isImageFile || isModelFile || isExternalMediaFile,
    onEnterSourceMode: handleEnterSourceMode,
    onRefreshFile: fileQuery.refresh,
    relativePath,
  });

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
          onChangeText={updateDraftText}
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
                  clearSavedOverride();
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
