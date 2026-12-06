import { resolveReadImagePreview } from "@t3tools/client-runtime/state/read-image-preview";
import { shouldRenderActivityOutputAsMarkdown } from "@t3tools/client-runtime/state/thread-activity";
import {
  EventId,
  type EnvironmentId,
  type OrchestrationThreadActivityContent,
  type ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import type { ThreadFeedActivity } from "../../lib/threadActivity";
import { useAssetUrlState } from "../../state/assets";
import { loadThreadActivityContent } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { WorkspaceFileImagePreview } from "../files/WorkspaceFileImagePreview";

/**
 * Mounted only while a work-log row is expanded so full off-band output is
 * fetched on demand and immediately released from RAM on collapse.
 */
export function MobileExpandedWorkLogDetail(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly row: ThreadFeedActivity;
  readonly fallbackDetail: string | null;
  readonly onCopyRow: (rowId: string, value: string) => void;
}) {
  const loadActivityContent = useAtomCommand(loadThreadActivityContent, { reportFailure: false });
  const [loaded, setLoaded] = useState<OrchestrationThreadActivityContent | null>(null);
  const [loading, setLoading] = useState(props.row.hasFullOutput === true);
  const sourceActivityId = props.row.fullOutputSourceActivityId ?? props.row.id;

  useEffect(() => {
    if (props.row.hasFullOutput !== true) {
      setLoaded(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void loadActivityContent({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        activityId: EventId.make(sourceActivityId),
      },
    })
      .then((result) => {
        if (cancelled) return;
        if (result._tag === "Success" && Option.isSome(result.value)) {
          setLoaded(result.value.value);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    loadActivityContent,
    props.environmentId,
    props.row.createdAt,
    props.row.hasFullOutput,
    props.row.sourceActivityKind,
    props.threadId,
    sourceActivityId,
  ]);

  const content = loaded?.content ?? props.fallbackDetail;
  const isProse =
    content !== null &&
    shouldRenderActivityOutputAsMarkdown({
      outputFormat: loaded?.format ?? props.row.outputFormat,
      sourceActivityKind: props.row.sourceActivityKind,
      content,
    });

  return (
    <View className="ml-7 border-l border-neutral-300/60 pb-1 pl-3 pt-0.5 dark:border-white/[0.12]">
      {loading && loaded === null ? (
        <Text className="pb-1 text-3xs text-foreground-muted opacity-70">Loading full output…</Text>
      ) : null}
      {content ? (
        <ScrollView
          nestedScrollEnabled
          directionalLockEnabled
          showsVerticalScrollIndicator
          className="max-h-72"
          contentContainerStyle={{ paddingRight: 8 }}
        >
          <Text
            selectable
            className={cn(
              "leading-normal text-foreground-muted",
              isProse ? "text-xs" : "font-mono text-2xs",
            )}
          >
            {content}
          </Text>
        </ScrollView>
      ) : null}
      {loaded ? (
        <View className="mt-1 flex-row items-center justify-between">
          {loaded.truncated ? (
            <Text className="text-3xs text-foreground-muted opacity-65">Showing first 512 KB</Text>
          ) : (
            <View />
          )}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Copy full output"
            hitSlop={6}
            onPress={() => props.onCopyRow(props.row.id, loaded.content)}
            className="rounded px-1.5 py-0.5"
          >
            <Text className="font-t3-medium text-3xs text-foreground-muted">Copy full output</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

/** A snapshot stored as an attachment: fetched only when its row is opened. */
export function ToolSnapshotAttachmentPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
  readonly onOpenFullScreen: ((uri: string) => void) | undefined;
}) {
  const asset = useAssetUrlState(props.environmentId, {
    _tag: "attachment",
    attachmentId: props.attachmentId,
  });
  const [failed, setFailed] = useState(false);
  // Its picture is no longer stored, or can't be decoded: show nothing.
  if (asset._tag === "Failure" || failed) return null;
  return (
    <View className="ml-7 my-1 overflow-hidden rounded-lg" style={{ height: 220 }}>
      <WorkspaceFileImagePreview
        accessibilityLabel="Browser snapshot"
        uri={asset._tag === "Success" ? asset.url : null}
        onOpenFullScreen={props.onOpenFullScreen}
        onUnavailable={() => setFailed(true)}
      />
    </View>
  );
}

/** The page a browser snapshot captured. */
export function ToolSnapshotPreview(props: {
  readonly src: string;
  readonly onOpenFullScreen: ((uri: string) => void) | undefined;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return (
    <View className="ml-7 my-1 overflow-hidden rounded-lg" style={{ height: 220 }}>
      <WorkspaceFileImagePreview
        accessibilityLabel="Browser snapshot"
        uri={props.src}
        onOpenFullScreen={props.onOpenFullScreen}
        onUnavailable={() => setFailed(true)}
      />
    </View>
  );
}

export function ToolImagePreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly path: string;
  readonly sourceActivityId: string;
  readonly inlineSrc: string | undefined;
  readonly attachmentId: string | undefined;
  readonly onOpenFullScreen: ((uri: string) => void) | undefined;
}) {
  // The host's stored copy is the picture the agent saw and needs no file
  // lookup; the file is the fallback once the copy has expired.
  const [storedCopyFailed, setStoredCopyFailed] = useState(false);
  const showingStoredCopy = props.attachmentId !== undefined && !storedCopyFailed;
  const asset = useAssetUrlState(
    props.environmentId,
    showingStoredCopy
      ? { _tag: "attachment", attachmentId: props.attachmentId! }
      : {
          _tag: "workspace-file",
          threadId: props.threadId,
          path: props.path,
          sourceActivityId: EventId.make(props.sourceActivityId),
        },
  );
  const assetFailed = asset._tag === "Failure";
  useEffect(() => {
    if (showingStoredCopy && assetFailed) setStoredCopyFailed(true);
  }, [assetFailed, showingStoredCopy]);
  // A file that is gone falls back to the copy the tool kept, then to nothing.
  const [failedSrcs, setFailedSrcs] = useState<ReadonlySet<string>>(() => new Set());
  const preview = resolveReadImagePreview({
    assetFailed: !showingStoredCopy && assetFailed,
    assetUrl: asset._tag === "Success" ? asset.url : null,
    storedSrc: showingStoredCopy ? null : (props.inlineSrc ?? null),
    failedSrcs,
  });
  if (preview._tag === "Unavailable") return null;
  return (
    <View className="ml-7 my-1 overflow-hidden rounded-lg" style={{ height: 220 }}>
      <WorkspaceFileImagePreview
        accessibilityLabel={props.path}
        uri={preview._tag === "Image" ? preview.src : null}
        onOpenFullScreen={props.onOpenFullScreen}
        onUnavailable={(uri) =>
          showingStoredCopy
            ? setStoredCopyFailed(true)
            : setFailedSrcs((previous) => new Set(previous).add(uri))
        }
      />
    </View>
  );
}
