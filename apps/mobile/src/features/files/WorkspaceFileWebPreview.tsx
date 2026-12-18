import { useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { WebView } from "react-native-webview";

import { AppText as Text } from "../../components/AppText";
import { LoadingStrip } from "../../components/LoadingStrip";
import {
  isAllowedWorkspaceFileNavigation,
  resolveWorkspaceFileOrigin,
} from "./workspaceFileWebPreview.logic";

export function WorkspaceFileWebPreview(props: { readonly uri: string | null }) {
  const [loadProgress, setLoadProgress] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);

  if (props.uri === null) {
    return (
      <View className="flex-1 items-center justify-center gap-3 bg-card px-6">
        <ActivityIndicator />
        <Text className="text-center text-sm text-foreground-muted">Preparing preview...</Text>
      </View>
    );
  }

  const entryOrigin = resolveWorkspaceFileOrigin(props.uri);
  if (entryOrigin === null) {
    return (
      <View className="flex-1 items-center justify-center gap-2 bg-card px-6">
        <Text className="text-center text-sm font-t3-bold text-foreground">Preview blocked</Text>
        <Text className="text-center text-xs text-foreground-muted">
          This file URL is not a supported HTTP(S) workspace asset.
        </Text>
      </View>
    );
  }

  const entryUri = props.uri;

  return (
    <View className="relative flex-1 bg-card">
      {loadProgress > 0 && loadProgress < 1 ? <LoadingStrip progress={loadProgress} /> : null}
      {loadError ? (
        <View className="border-b border-border bg-card px-4 py-2">
          <Text className="text-xs font-t3-bold text-foreground">Preview failed</Text>
          <Text className="mt-0.5 text-xs leading-snug text-foreground-muted">{loadError}</Text>
        </View>
      ) : null}
      <WebView
        source={{ uri: entryUri }}
        originWhitelist={[`${entryOrigin}/*`, "about:blank"]}
        incognito
        sharedCookiesEnabled={false}
        thirdPartyCookiesEnabled={false}
        domStorageEnabled={false}
        javaScriptCanOpenWindowsAutomatically={false}
        allowsBackForwardNavigationGestures={false}
        allowsFullscreenVideo
        setSupportMultipleWindows={false}
        startInLoadingState
        onShouldStartLoadWithRequest={(request) => {
          if (isAllowedWorkspaceFileNavigation(request.url, entryUri)) return true;
          setLoadError("Navigation outside the signed workspace asset host was blocked.");
          return false;
        }}
        onLoadProgress={(event) => {
          setLoadProgress(event.nativeEvent.progress);
        }}
        onLoadStart={() => {
          setLoadProgress(0.05);
          setLoadError(null);
        }}
        onLoadEnd={() => {
          setLoadProgress(0);
        }}
        onError={(event) => {
          setLoadProgress(0);
          setLoadError(event.nativeEvent.description || "The file could not be rendered.");
        }}
        renderLoading={() => (
          <View className="absolute inset-0 items-center justify-center bg-card">
            <ActivityIndicator />
          </View>
        )}
        style={{ flex: 1, backgroundColor: "transparent" }}
      />
    </View>
  );
}
