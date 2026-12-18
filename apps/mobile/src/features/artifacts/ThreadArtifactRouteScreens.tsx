import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  EnvironmentId,
  ThreadArtifactId,
  ThreadId,
  type AssetResource,
  type ThreadArtifact,
  type ThreadArtifactDetail,
  type ThreadArtifactSummary,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  View,
} from "react-native";
import { WebView } from "react-native-webview";

import {
  THREAD_ARTIFACT_PRESETS,
  matchThreadArtifactPreset,
  type ThreadArtifactPreset,
} from "@t3tools/client-runtime/state/thread-artifact-presets";
import {
  deleteThreadArtifacts,
  isPendingThreadArtifact,
  isRevisingThreadArtifact,
} from "@t3tools/client-runtime/state/thread-artifacts";

import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { SymbolView } from "../../components/AppSymbol";
import { EmptyState } from "../../components/EmptyState";
import { useThemeColor } from "../../lib/useThemeColor";
import { useAssetUrl, useHeldArtifactUrl } from "../../state/assets";
import { useEnvironmentQuery } from "../../state/query";
import { threadArtifactEnvironment } from "../../state/threadArtifacts";
import { useAtomCommand } from "../../state/use-atom-command";
import { isAllowedArtifactNavigation, resolveArtifactOrigin } from "./artifactNavigation";

function commandErrorMessage(cause: Cause.Cause<unknown>, fallback: string): string {
  const failure = Cause.squash(cause);
  return failure instanceof Error && failure.message.trim().length > 0 ? failure.message : fallback;
}

type ArtifactRequestModalProps =
  | {
      readonly mode: "create";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly onClose: () => void;
      readonly onRequested: (detail: ThreadArtifactDetail) => void;
    }
  | {
      readonly mode: "revise";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly artifact: Pick<ThreadArtifact, "artifactId" | "title" | "currentRevision">;
      readonly onClose: () => void;
      readonly onRequested: (detail: ThreadArtifactDetail) => void;
    };

function ArtifactRequestModal(props: ArtifactRequestModalProps) {
  const requestArtifact = useAtomCommand(threadArtifactEnvironment.request, {
    reportFailure: false,
  });
  const requestRevision = useAtomCommand(threadArtifactEnvironment.requestRevision, {
    reportFailure: false,
  });
  const [description, setDescription] = useState("");
  const [title, setTitle] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submittingRef = useRef(false);

  const isRevise = props.mode === "revise";
  const trimmedDescription = description.trim();
  const canSubmit = trimmedDescription.length > 0 && !submitting;
  const activePreset = isRevise ? null : matchThreadArtifactPreset({ description, title });

  const selectPreset = (preset: ThreadArtifactPreset) => {
    if (activePreset?.id === preset.id) {
      setDescription("");
      setTitle("");
    } else {
      setDescription(preset.description);
      setTitle(preset.title);
    }
    setError(null);
  };

  const cancel = () => {
    if (!submittingRef.current) props.onClose();
  };

  const submit = async () => {
    if (!canSubmit || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    const trimmedTitle = title.trim();
    const outcome =
      props.mode === "create"
        ? await requestArtifact({
            environmentId: props.environmentId,
            input: {
              threadId: props.threadId,
              description: trimmedDescription,
              ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
            },
          })
        : await requestRevision({
            environmentId: props.environmentId,
            input: {
              threadId: props.threadId,
              artifactId: props.artifact.artifactId,
              description: trimmedDescription,
              ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
            },
          });
    submittingRef.current = false;
    setSubmitting(false);
    if (outcome._tag === "Failure") {
      setError(
        commandErrorMessage(
          outcome.cause,
          isRevise
            ? "Could not request a revision for this artifact."
            : "Could not request this artifact.",
        ),
      );
      return;
    }
    props.onClose();
    props.onRequested(outcome.value);
  };

  return (
    <Modal
      visible
      transparent
      animationType="fade"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={cancel}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        className="flex-1 bg-backdrop"
      >
        <ScrollView
          bounces={false}
          keyboardShouldPersistTaps="handled"
          contentContainerClassName="flex-grow items-center justify-center px-5 py-6"
        >
          <View
            accessibilityViewIsModal
            className="w-full max-w-md gap-4 rounded-2xl border border-border bg-sheet p-5"
          >
            <View className="gap-1">
              <Text accessibilityRole="header" className="text-xl font-t3-bold text-foreground">
                {isRevise ? "Request revision" : "New artifact"}
              </Text>
              <Text className="text-sm text-foreground-muted">
                {isRevise
                  ? `Describe how the agent should update “${props.artifact.title}”. Unfinished work completes first, then the revision publishes here.`
                  : "Describe what you want the agent to build, or start from a preset. It will finish any needed work first and render here once ready."}
              </Text>
            </View>

            {!isRevise ? (
              <View className="gap-1.5">
                <Text className="text-xs font-t3-medium text-foreground-muted">Presets</Text>
                <View className="flex-row flex-wrap gap-x-2.5 gap-y-4">
                  {THREAD_ARTIFACT_PRESETS.map((preset) => {
                    const selected = activePreset?.id === preset.id;
                    return (
                      <Pressable
                        key={preset.id}
                        accessibilityRole="button"
                        accessibilityState={{ selected, disabled: submitting }}
                        hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
                        disabled={submitting}
                        onPress={() => selectPreset(preset)}
                        className={`rounded-lg border px-2.5 py-1.5 disabled:opacity-50 ${
                          selected ? "border-primary bg-primary/15" : "border-border bg-card"
                        }`}
                      >
                        <Text
                          className={`text-xs font-t3-medium ${
                            selected ? "text-foreground" : "text-foreground-muted"
                          }`}
                        >
                          {preset.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}

            <View className="gap-1.5">
              <Text className="text-sm font-t3-bold text-foreground">
                {isRevise ? "What should change? *" : "Description *"}
              </Text>
              <TextInput
                accessibilityLabel={isRevise ? "Revision description" : "Artifact description"}
                autoFocus
                multiline
                numberOfLines={4}
                editable={!submitting}
                maxLength={4_000}
                textAlignVertical="top"
                className="min-h-24 rounded-xl border border-border bg-card px-3 py-2.5 text-base text-foreground"
                placeholder={
                  isRevise
                    ? "e.g., Add a 30-day filter and highlight outliers"
                    : "e.g., A graph of the most recent emails containing quarterly updates"
                }
                value={description}
                onChangeText={(value) => {
                  setDescription(value);
                  setError(null);
                }}
              />
            </View>

            <View className="gap-1.5">
              <Text className="text-sm font-t3-bold text-foreground">
                {isRevise ? "New title (optional)" : "Title (optional)"}
              </Text>
              <TextInput
                accessibilityLabel="Artifact title"
                editable={!submitting}
                maxLength={160}
                returnKeyType="done"
                className="min-h-11 rounded-xl border border-border bg-card px-3 py-2 text-base text-foreground"
                placeholder={
                  isRevise ? props.artifact.title : "Leave blank for the agent to name it"
                }
                value={title}
                onChangeText={(value) => {
                  setTitle(value);
                  setError(null);
                }}
              />
            </View>

            {error !== null ? (
              <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
                {error}
              </Text>
            ) : null}

            <View className="flex-row justify-end gap-2">
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: submitting }}
                disabled={submitting}
                className="min-h-11 items-center justify-center rounded-xl px-4 disabled:opacity-50"
                onPress={cancel}
              >
                <Text className="font-t3-bold text-foreground">Cancel</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: !canSubmit, busy: submitting }}
                disabled={!canSubmit}
                className="min-h-11 items-center justify-center rounded-xl bg-primary px-4 disabled:opacity-50"
                onPress={() => void submit()}
              >
                <Text className="font-t3-bold text-primary-foreground">
                  {submitting
                    ? isRevise
                      ? "Requesting…"
                      : "Creating…"
                    : isRevise
                      ? "Request revision"
                      : "Create artifact"}
                </Text>
              </Pressable>
            </View>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  );
}

type ThreadArtifactListRouteProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId: string;
}>;

function ArtifactIcon(props: {
  readonly environmentId: EnvironmentId;
  readonly summary: ThreadArtifactSummary;
}) {
  const iconSubtleColor = useThemeColor("--color-icon-subtle");
  const pending = isPendingThreadArtifact(props.summary.artifact);
  const uri = useAssetUrl(props.environmentId, props.summary.iconResource);
  if (pending) {
    return (
      <View className="size-10 items-center justify-center rounded-xl bg-subtle">
        <SymbolView name="clock" size={18} tintColor={iconSubtleColor} />
      </View>
    );
  }
  return uri ? (
    <Image accessibilityIgnoresInvertColors source={{ uri }} className="size-10 rounded-xl" />
  ) : (
    <View className="size-10 items-center justify-center rounded-xl bg-primary/10">
      <Text className="text-lg font-t3-bold text-primary">A</Text>
    </View>
  );
}

function useArtifactList(environmentId: EnvironmentId, threadId: ThreadId) {
  const atom = useMemo(
    () =>
      threadArtifactEnvironment.list({
        environmentId,
        input: { threadId, includeArchived: true },
      }),
    [environmentId, threadId],
  );
  const result = useAtomValue(atom);
  return { result, data: Option.getOrNull(AsyncResult.value(result)) };
}

export function ThreadArtifactsRouteScreen({ route }: ThreadArtifactListRouteProps) {
  const navigation = useNavigation();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const threadId = ThreadId.make(route.params.threadId);
  const { result, data } = useArtifactList(environmentId, threadId);
  const artifacts = data?.artifacts ?? [];
  // Selecting picks several to delete at once; null while just browsing.
  const [selected, setSelected] = useState<ReadonlySet<ThreadArtifactId> | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [requestModalOpen, setRequestModalOpen] = useState(false);
  const primaryForeground = useThemeColor("--color-primary-foreground");
  const deleteArtifact = useAtomCommand(threadArtifactEnvironment.delete, {
    reportFailure: false,
  });
  const chosen = artifacts
    .map((summary) => summary.artifact.artifactId)
    .filter((artifactId) => selected?.has(artifactId) === true);
  const plural = (count: number) => (count === 1 ? "1 artifact" : `${count} artifacts`);
  const toggle = (artifactId: ThreadArtifactId) =>
    setSelected((current) => {
      const next = new Set(current ?? []);
      if (next.has(artifactId)) next.delete(artifactId);
      else next.add(artifactId);
      return next;
    });
  const deleteChosen = async () => {
    setDeleting(true);
    const failed = await deleteThreadArtifacts(chosen, async (artifactId) => {
      const outcome = await deleteArtifact({ environmentId, input: { threadId, artifactId } });
      return outcome._tag === "Success";
    });
    setDeleting(false);
    if (failed.length > 0) {
      setSelected(new Set(failed));
      Alert.alert(
        `${plural(failed.length)} could not be deleted`,
        "They are still selected. Reconnect to the host and try again.",
      );
      return;
    }
    setSelected(null);
  };
  const confirmDelete = () =>
    Alert.alert(
      `Delete ${plural(chosen.length)}?`,
      "They and every revision of them will be removed from the host. Unlike archiving, this cannot be undone.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Delete", style: "destructive", onPress: () => void deleteChosen() },
      ],
    );

  return (
    <ScrollView
      className="flex-1 bg-screen"
      contentInsetAdjustmentBehavior="automatic"
      showsHorizontalScrollIndicator={false}
      contentContainerClassName="min-w-0 gap-3 px-4 py-5"
    >
      <View className="min-w-0 flex-row items-center gap-2">
        <Text className="min-w-0 flex-1 text-sm text-foreground-muted">
          Portable previews published by this thread. They stay on the connected host.
        </Text>
        {selected === null && artifacts.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Request new artifact"
            className="min-h-11 justify-center rounded-xl bg-primary px-3"
            onPress={() => setRequestModalOpen(true)}
          >
            <Text className="text-sm font-t3-bold text-primary-foreground">New artifact</Text>
          </Pressable>
        ) : null}
        {artifacts.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={selected === null ? "Select artifacts" : "Done selecting"}
            className="min-h-11 justify-center px-2"
            disabled={deleting}
            onPress={() => setSelected(selected === null ? new Set() : null)}
          >
            <Text className="text-base font-t3-bold text-primary">
              {selected === null ? "Select" : "Done"}
            </Text>
          </Pressable>
        ) : null}
      </View>
      {selected !== null && artifacts.length > 0 ? (
        <View className="min-w-0 flex-row items-center gap-2">
          <Pressable
            accessibilityRole="button"
            className="min-h-11 justify-center px-2"
            disabled={deleting}
            onPress={() =>
              setSelected(
                chosen.length === artifacts.length
                  ? new Set()
                  : new Set(artifacts.map((summary) => summary.artifact.artifactId)),
              )
            }
          >
            <Text className="text-base text-primary">
              {chosen.length === artifacts.length ? "Select none" : "Select all"}
            </Text>
          </Pressable>
          <View className="flex-1" />
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: chosen.length === 0 || deleting, busy: deleting }}
            className="min-h-11 justify-center rounded-full bg-red-600 px-4 disabled:opacity-40"
            disabled={chosen.length === 0 || deleting}
            onPress={confirmDelete}
          >
            <Text className="text-base font-t3-bold text-white">
              {deleting
                ? "Deleting…"
                : chosen.length === 0
                  ? "Delete"
                  : `Delete ${plural(chosen.length)}`}
            </Text>
          </Pressable>
        </View>
      ) : null}
      {result._tag === "Failure" ? (
        <EmptyState title="Artifacts unavailable" detail="Reconnect to this host and try again." />
      ) : data === null ? (
        <View className="min-h-32 items-center justify-center gap-3">
          <ActivityIndicator />
          <Text className="text-sm text-foreground-muted">Loading artifacts…</Text>
        </View>
      ) : artifacts.length === 0 ? (
        <View className="items-center gap-3">
          <EmptyState
            title="No artifacts yet"
            detail="Request a new artifact below or ask the agent to publish one in chat."
          />
          <Pressable
            accessibilityRole="button"
            className="min-h-11 items-center justify-center rounded-xl bg-primary px-5"
            onPress={() => setRequestModalOpen(true)}
          >
            <Text className="font-t3-bold text-primary-foreground">New artifact</Text>
          </Pressable>
        </View>
      ) : (
        artifacts.map((summary) => {
          const pending = isPendingThreadArtifact(summary.artifact);
          const revising = isRevisingThreadArtifact(summary.artifact);
          return (
            <Pressable
              key={summary.artifact.artifactId}
              accessibilityLabel={
                selected === null
                  ? `Open ${summary.artifact.title}`
                  : `Select ${summary.artifact.title}`
              }
              accessibilityRole={selected === null ? "button" : "checkbox"}
              accessibilityState={
                selected === null
                  ? undefined
                  : { checked: selected.has(summary.artifact.artifactId) }
              }
              className="min-h-14 min-w-0 flex-row items-center gap-3 rounded-2xl border border-border bg-sheet px-3 py-3 active:bg-subtle"
              onPress={() =>
                selected !== null
                  ? toggle(summary.artifact.artifactId)
                  : navigation.navigate("ThreadArtifact", {
                      environmentId: String(environmentId),
                      threadId: String(threadId),
                      artifactId: String(summary.artifact.artifactId),
                    })
              }
            >
              {selected !== null ? (
                <View
                  className={`size-6 items-center justify-center rounded-full border-2 ${
                    selected.has(summary.artifact.artifactId)
                      ? "border-primary bg-primary"
                      : "border-border"
                  }`}
                >
                  {selected.has(summary.artifact.artifactId) ? (
                    <SymbolView name="checkmark" size={13} tintColor={primaryForeground} />
                  ) : null}
                </View>
              ) : null}
              <ArtifactIcon environmentId={environmentId} summary={summary} />
              <View className="min-w-0 flex-1">
                <Text className="text-base font-t3-bold text-foreground" numberOfLines={1}>
                  {summary.artifact.title}
                </Text>
                <Text className="text-sm text-foreground-muted" numberOfLines={2}>
                  {pending
                    ? "Work in progress"
                    : revising
                      ? `Revising · revision ${summary.artifact.currentRevision}`
                      : `${summary.artifact.archivedAt ? "Archived" : summary.artifact.kind} · revision ${summary.artifact.currentRevision}`}
                </Text>
              </View>
            </Pressable>
          );
        })
      )}
      {requestModalOpen ? (
        <ArtifactRequestModal
          mode="create"
          environmentId={environmentId}
          threadId={threadId}
          onClose={() => setRequestModalOpen(false)}
          onRequested={(detail) => {
            navigation.navigate("ThreadArtifact", {
              environmentId: String(environmentId),
              threadId: String(threadId),
              artifactId: String(detail.artifact.artifactId),
            });
          }}
        />
      ) : null}
    </ScrollView>
  );
}

type ThreadArtifactRouteProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId: string;
  readonly artifactId: string;
}>;

function ArtifactWebSurface(props: { readonly title: string; readonly uri: string | null }) {
  const [error, setError] = useState<string | null>(null);

  if (props.uri === null) {
    return (
      <View className="flex-1 items-center justify-center gap-3 bg-card px-6">
        <ActivityIndicator />
        <Text className="text-center text-sm text-foreground-muted">Preparing preview…</Text>
      </View>
    );
  }
  const entryUri = props.uri;
  const entryOrigin = resolveArtifactOrigin(entryUri);
  if (entryOrigin === null) {
    return (
      <View className="flex-1 items-center justify-center gap-2 bg-card px-6">
        <Text className="text-center text-sm font-t3-bold text-foreground">Preview blocked</Text>
        <Text className="text-center text-xs text-foreground-muted">
          This artifact URL is not a supported HTTP(S) host surface.
        </Text>
      </View>
    );
  }

  return (
    <View className="min-h-0 flex-1 bg-card">
      {error ? (
        <View className="border-b border-border bg-sheet px-4 py-2">
          <Text className="text-xs font-t3-bold text-foreground">Preview failed</Text>
          <Text className="text-xs text-foreground-muted">{error}</Text>
        </View>
      ) : null}
      <WebView
        source={{ uri: entryUri }}
        accessibilityLabel={`${props.title} artifact preview`}
        originWhitelist={[`${entryOrigin}/*`, "about:blank"]}
        incognito
        sharedCookiesEnabled={false}
        thirdPartyCookiesEnabled={false}
        domStorageEnabled={false}
        javaScriptCanOpenWindowsAutomatically={false}
        setSupportMultipleWindows={false}
        allowsBackForwardNavigationGestures={false}
        // Videos in an artifact play in the page, and can still go full screen.
        allowsInlineMediaPlayback
        allowsFullscreenVideo
        onShouldStartLoadWithRequest={(request) => {
          if (isAllowedArtifactNavigation(request.url, entryUri)) return true;
          setError("This artifact tried to leave its signed host surface. Navigation was blocked.");
          return false;
        }}
        onLoadStart={() => setError(null)}
        onError={(event) =>
          setError(event.nativeEvent.description || "The artifact could not be rendered.")
        }
        renderLoading={() => (
          <View className="absolute inset-0 items-center justify-center bg-card">
            <ActivityIndicator />
          </View>
        )}
        startInLoadingState
        style={{ flex: 1, backgroundColor: "transparent" }}
      />
    </View>
  );
}

export function ThreadArtifactRouteScreen({ route }: ThreadArtifactRouteProps) {
  const navigation = useNavigation();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const threadId = ThreadId.make(route.params.threadId);
  const artifactId = ThreadArtifactId.make(route.params.artifactId);
  const { result: listResult, data: list } = useArtifactList(environmentId, threadId);
  const summary = list?.artifacts.find((entry) => entry.artifact.artifactId === artifactId) ?? null;
  const detailAtom = useMemo(
    () =>
      threadArtifactEnvironment.detail({
        environmentId,
        input: { threadId, artifactId },
      }),
    [artifactId, environmentId, threadId],
  );
  const detail = useEnvironmentQuery(detailAtom);
  // Prefer the live summary so a new publish can raise the update banner even
  // while the bounded revision-detail query remains cached.
  const artifact = summary?.artifact ?? detail.data?.artifact ?? null;
  const [revisionSelection, setRevisionSelection] = useState<{
    readonly artifactId: string;
    readonly revision: number;
  } | null>(null);
  const [busyAction, setBusyAction] = useState<"archive" | "cancel" | null>(null);
  const iconSubtleColor = useThemeColor("--color-icon-subtle");
  const busy = busyAction !== null;
  const [reviseModalOpen, setReviseModalOpen] = useState(false);
  const revisingBaseRevisionRef = useRef<number | null>(null);
  const displayedRevision =
    revisionSelection?.artifactId === artifactId ? revisionSelection.revision : null;
  const pinnedRevision = displayedRevision ?? artifact?.currentRevision ?? null;
  const isPending = artifact ? isPendingThreadArtifact(artifact) : pinnedRevision === 0;
  const isRevising = artifact !== null && isRevisingThreadArtifact(artifact);

  useEffect(() => {
    revisingBaseRevisionRef.current = null;
  }, [artifactId]);

  useEffect(() => {
    if (artifact === null) return;
    if (displayedRevision === null) {
      setRevisionSelection({ artifactId, revision: artifact.currentRevision });
      return;
    }
    if (isRevisingThreadArtifact(artifact) && displayedRevision === artifact.currentRevision) {
      revisingBaseRevisionRef.current = artifact.currentRevision;
    }
    // Pending placeholder -> Revision 1 transitions automatically once published.
    if (displayedRevision === 0 && artifact.currentRevision >= 1) {
      revisingBaseRevisionRef.current = null;
      setRevisionSelection({ artifactId, revision: artifact.currentRevision });
      detail.refresh();
      return;
    }
    // Requested revision -> latest transitions automatically once published.
    const revisingBase = revisingBaseRevisionRef.current;
    if (
      revisingBase !== null &&
      displayedRevision === revisingBase &&
      artifact.currentRevision > revisingBase &&
      !isRevisingThreadArtifact(artifact)
    ) {
      revisingBaseRevisionRef.current = null;
      setRevisionSelection({ artifactId, revision: artifact.currentRevision });
      detail.refresh();
    }
  }, [artifact, artifactId, detail, displayedRevision]);

  const revision =
    pinnedRevision !== null && pinnedRevision >= 1
      ? (detail.data?.revisions.find((entry) => entry.revision === pinnedRevision) ??
        (summary?.revision?.revision === pinnedRevision ? summary.revision : null))
      : null;
  const resource = useMemo<AssetResource | null>(() => {
    if (pinnedRevision === null || pinnedRevision < 1) return null;
    if (summary?.entryResource?.revision === pinnedRevision) return summary.entryResource;
    if (detail.data?.entryResource?.revision === pinnedRevision) return detail.data.entryResource;
    if (!revision) return null;
    return {
      _tag: "artifact-revision",
      threadId: artifact?.threadId ?? threadId,
      artifactId,
      revision: pinnedRevision,
      path: revision.entryPath,
    };
  }, [artifact?.threadId, artifactId, detail.data, pinnedRevision, revision, summary, threadId]);
  const uri = useHeldArtifactUrl(environmentId, resource, `${artifactId}/${pinnedRevision}`);
  const archive = useAtomCommand(threadArtifactEnvironment.archive, { reportFailure: false });
  const restore = useAtomCommand(threadArtifactEnvironment.restore, { reportFailure: false });
  const cancelRequest = useAtomCommand(threadArtifactEnvironment.cancelRequest, {
    reportFailure: false,
  });
  const updateAvailable =
    !isPending &&
    pinnedRevision !== null &&
    pinnedRevision >= 1 &&
    artifact !== null &&
    artifact.currentRevision > pinnedRevision;

  const toggleArchived = async () => {
    if (!artifact || busy) return;
    setBusyAction("archive");
    const command = artifact.archivedAt === null ? archive : restore;
    const outcome = await command({ environmentId, input: { threadId, artifactId } });
    setBusyAction(null);
    if (outcome._tag === "Failure") {
      Alert.alert(
        artifact.archivedAt === null ? "Could not archive artifact" : "Could not restore artifact",
        "Reconnect to the host and try again.",
      );
    } else {
      detail.refresh();
    }
  };

  const performCancelRequest = async () => {
    if (busy) return;
    setBusyAction("cancel");
    const wasPendingCreate = isPending;
    const outcome = await cancelRequest({ environmentId, input: { threadId, artifactId } });
    setBusyAction(null);
    if (outcome._tag === "Failure") {
      Alert.alert(
        wasPendingCreate ? "Could not cancel request" : "Could not dismiss revision",
        "Reconnect to the host and try again.",
      );
      return;
    }
    revisingBaseRevisionRef.current = null;
    if (outcome.value.removedArtifact) {
      navigation.goBack();
      return;
    }
    detail.refresh();
  };

  if (listResult._tag === "Failure" || detail.error) {
    return (
      <View className="flex-1 items-center justify-center bg-screen px-6">
        <EmptyState title="Artifact unavailable" detail="Reconnect to this host and try again." />
      </View>
    );
  }

  const pendingRequestPrompt = artifact?.pendingRequest?.prompt ?? artifact?.description ?? null;
  const agentWillAssignTitle =
    isPending && (artifact?.pendingRequest?.requestedTitle ?? null) === null;

  return (
    <View className="min-h-0 min-w-0 flex-1 bg-screen">
      {updateAvailable && artifact ? (
        <View className="min-w-0 flex-row flex-wrap items-center gap-2 border-b border-border bg-sheet px-3 py-2">
          <Text className="min-w-0 flex-1 text-sm text-foreground">
            Revision {artifact.currentRevision} is ready. Viewing revision {pinnedRevision}.
          </Text>
          <Pressable
            accessibilityRole="button"
            className="min-h-11 justify-center rounded-xl border border-border px-3"
            onPress={() => setRevisionSelection({ artifactId, revision: artifact.currentRevision })}
          >
            <Text className="font-t3-bold text-foreground">Use latest</Text>
          </Pressable>
        </View>
      ) : null}
      <View className="min-w-0 flex-row flex-wrap items-center justify-between gap-2 border-b border-border bg-sheet px-3 py-2">
        <View className="min-w-[140px] flex-1">
          <Text className="font-t3-bold text-foreground" numberOfLines={1}>
            {artifact?.title ?? "Artifact"}
          </Text>
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {isPending
              ? "Work in progress"
              : `${artifact?.kind ?? "artifact"}${pinnedRevision ? ` · revision ${pinnedRevision}` : ""}`}
          </Text>
        </View>
        <View className="shrink-0 flex-row items-center gap-2">
          {isPending ? (
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              className="min-h-11 justify-center rounded-xl border border-border px-3"
              onPress={() => void performCancelRequest()}
            >
              <Text className="font-t3-bold text-foreground">
                {busyAction === "cancel" ? "Cancelling…" : "Cancel request"}
              </Text>
            </Pressable>
          ) : (
            <>
              {artifact && artifact.archivedAt === null ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  className="min-h-11 justify-center rounded-xl border border-border px-3"
                  onPress={() => setReviseModalOpen(true)}
                >
                  <Text className="font-t3-bold text-foreground">Revise</Text>
                </Pressable>
              ) : null}
              {artifact ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  className="min-h-11 justify-center rounded-xl border border-border px-3"
                  onPress={() => void toggleArchived()}
                >
                  <Text className="font-t3-bold text-foreground">
                    {busyAction === "archive"
                      ? "Saving…"
                      : artifact.archivedAt
                        ? "Restore"
                        : "Archive"}
                  </Text>
                </Pressable>
              ) : null}
            </>
          )}
        </View>
      </View>
      {isRevising && artifact?.pendingRequest ? (
        <View className="min-w-0 flex-row flex-wrap items-center gap-2 border-b border-border bg-subtle px-3 py-2">
          <View className="min-w-0 flex-1 gap-0.5">
            <Text className="text-xs font-t3-bold text-foreground">Revision in progress</Text>
            <Text className="text-xs text-foreground-muted" numberOfLines={2}>
              {artifact.pendingRequest.prompt}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            className="min-h-10 justify-center rounded-xl border border-border px-3"
            onPress={() => void performCancelRequest()}
          >
            <Text className="text-xs font-t3-bold text-foreground">
              {busyAction === "cancel" ? "Dismissing…" : "Dismiss"}
            </Text>
          </Pressable>
        </View>
      ) : null}
      {isPending ? (
        <ScrollView
          className="flex-1 bg-card"
          contentContainerClassName="flex-grow items-center justify-center px-5 py-8"
        >
          <View className="w-full max-w-md gap-3 rounded-2xl border border-border bg-sheet p-5">
            <View className="flex-row items-center gap-3">
              <View className="size-10 items-center justify-center rounded-xl bg-subtle">
                <SymbolView name="clock" size={20} tintColor={iconSubtleColor} />
              </View>
              <View className="min-w-0 flex-1">
                <Text className="text-base font-t3-bold text-foreground">Work in progress</Text>
                <Text className="text-xs text-foreground-muted">
                  {agentWillAssignTitle
                    ? "The agent will assign a title and render this artifact here as soon as it is ready."
                    : "This artifact will render here automatically as soon as the agent finishes it."}
                </Text>
              </View>
            </View>
            {pendingRequestPrompt ? (
              <View className="gap-1 rounded-xl border border-border bg-card p-3">
                <Text className="text-xs font-t3-bold uppercase text-foreground-muted">
                  Request
                </Text>
                <Text className="text-sm text-foreground">{pendingRequestPrompt}</Text>
              </View>
            ) : null}
            <Text className="text-xs text-foreground-muted">
              If any prerequisite work in this chat is still unfinished, the agent will complete it
              first before publishing.
            </Text>
          </View>
        </ScrollView>
      ) : (
        <ArtifactWebSurface title={artifact?.title ?? "Artifact"} uri={uri} />
      )}
      {reviseModalOpen && artifact ? (
        <ArtifactRequestModal
          mode="revise"
          environmentId={environmentId}
          threadId={threadId}
          artifact={artifact}
          onClose={() => setReviseModalOpen(false)}
          onRequested={(requestedDetail) => {
            revisingBaseRevisionRef.current = requestedDetail.artifact.currentRevision;
            detail.refresh();
          }}
        />
      ) : null}
    </View>
  );
}
