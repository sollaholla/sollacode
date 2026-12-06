import { ActivityIndicator, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { EmptyState } from "../../components/EmptyState";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { FileMarkdownPreview } from "./FileMarkdownPreview";
import { SourceFileSurface } from "./SourceFileSurface";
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

export type FileViewMode = "preview" | "source";

export function defaultViewMode(path: string | null): FileViewMode {
  return path !== null &&
    (isBrowserPreviewFile(path) || isImagePreviewFile(path) || isModelPreviewFile(path))
    ? "preview"
    : "source";
}

export function FilesUnavailable() {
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

/**
 * Renders the appropriate preview or source surface for a workspace file based
 * on its media type and active view mode.
 */
export function FileContent(props: {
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
