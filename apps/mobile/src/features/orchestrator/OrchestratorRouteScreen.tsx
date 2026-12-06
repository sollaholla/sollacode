import type { EnvironmentId } from "@t3tools/contracts";
import { useMemo } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { WebView } from "react-native-webview";

import { AppText as Text } from "../../components/AppText";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useEnvironments } from "../../state/environments";
import { usePreparedConnection } from "../../state/session";
import { resolveWorkspaceFileOrigin } from "../files/workspaceFileWebPreview.logic";
import {
  buildOrchestratorUrl,
  isSameEnvironmentOrigin,
  ORCHESTRATOR_ROUTE_PATH,
} from "./orchestratorUrl";

/**
 * The orchestrator, full screen, on the phone.
 *
 * Hosts the web client's `/orchestrator` route rather than reimplementing the
 * voice session natively. The session is WebRTC straight to OpenAI and already
 * exists there, complete with thread routing, the language pin, waking on
 * awaited work and ending by voice; a second native realtime client would be a
 * second thing to keep in step. Running it here puts the microphone and the
 * audio on the phone, which is what makes it usable on a walk with headphones.
 */
export function OrchestratorRouteScreen() {
  return (
    <EnvironmentWebScreen
      routePath={ORCHESTRATOR_ROUTE_PATH}
      query=""
      notConnected="Connect to a Solla Code environment to talk to the orchestrator from here."
    />
  );
}

/**
 * One of the environment's own web pages, full screen, with the microphone and
 * autoplay the voice pages need. Agent calls pass the environment the call
 * belongs to; the orchestrator leaves it out and gets the first one.
 * `onMessage` receives what the page posts to the app; agent calls use it to
 * learn which calls the page holds.
 */
export function EnvironmentWebScreen(props: {
  readonly routePath: string;
  readonly query: string;
  readonly notConnected: string;
  readonly environmentId?: EnvironmentId;
  readonly onMessage?: (data: string) => void;
}) {
  // Without an explicit environment, the first connected one: on a phone there
  // is one Mac being driven, and making the user pick before they can talk
  // defeats the point.
  const { environments } = useEnvironments();
  const environmentId = props.environmentId ?? environments[0]?.environmentId ?? null;
  const onMessage = props.onMessage;
  const preparedConnection = usePreparedConnection(environmentId);
  const httpBaseUrl =
    preparedConnection._tag === "Some" ? preparedConnection.value.httpBaseUrl : null;
  const source = useMemo(() => {
    const uri = buildOrchestratorUrl(httpBaseUrl, props.routePath, props.query);
    return uri === null ? null : { uri };
  }, [httpBaseUrl, props.query, props.routePath]);

  const entryOrigin = source === null ? null : resolveWorkspaceFileOrigin(source.uri);

  if (source === null || entryOrigin === null) {
    return (
      <View style={styles.empty}>
        <Text style={styles.emptyTitle}>Not connected</Text>
        <Text style={styles.emptyBody}>{props.notConnected}</Text>
      </View>
    );
  }

  return (
    <WebView
      source={source}
      style={styles.web}
      originWhitelist={[`${entryOrigin}/*`, "about:blank"]}
      javaScriptCanOpenWindowsAutomatically={false}
      setSupportMultipleWindows={false}
      // The voice session starts audio without a further gesture once the user
      // taps the orb, and inline playback keeps it out of the fullscreen video
      // player on iOS.
      mediaPlaybackRequiresUserAction={false}
      allowsInlineMediaPlayback
      // WKWebView otherwise prompts for the microphone on every session, on top
      // of the OS prompt the app already asks for. Granting here is safe because
      // this WebView only ever loads the environment's own pages (the
      // orchestrator or an agent call) —
      // `onShouldStartLoadWithRequest` below enforces that.
      mediaCapturePermissionGrantType="grant"
      // Android needs the app-level RECORD_AUDIO permission (declared in
      // app.config.ts) before the WebView may capture at all.
      allowsProtectedMedia
      // Anything leaving the environment's own origin is a link, not the voice
      // UI, and replacing this screen with a web page would strand the user.
      onShouldStartLoadWithRequest={(request) => {
        if (isSameEnvironmentOrigin(request.url, httpBaseUrl)) return true;
        void tryOpenExternalUrl(request.url, "orchestrator-link");
        return false;
      }}
      // Always set, even where nothing is listening: the WebView only gives
      // the page `window.ReactNativeWebView` when it has a message handler,
      // and that is how the web client knows it is inside the phone app. It
      // then leaves agents' incoming calls to the app instead of ringing
      // inside the orchestrator.
      onMessage={(event) => onMessage?.(event.nativeEvent.data)}
      {...(Platform.OS === "android"
        ? {
            mixedContentMode: source.uri.startsWith("http://")
              ? ("compatibility" as const)
              : ("never" as const),
          }
        : {})}
    />
  );
}

const styles = StyleSheet.create({
  web: { flex: 1, backgroundColor: "transparent" },
  empty: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 8 },
  emptyTitle: { fontSize: 18, fontWeight: "600" },
  emptyBody: { fontSize: 14, opacity: 0.7, textAlign: "center" },
});
