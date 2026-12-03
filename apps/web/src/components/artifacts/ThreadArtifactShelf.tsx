import { useAtomValue } from "@effect/atom-react";
import {
  isPendingThreadArtifact,
  isRevisingThreadArtifact,
  threadArtifactIconResource,
  type ThreadArtifactSelectionTarget,
} from "@t3tools/client-runtime/state/thread-artifacts";
import type { AssetResource, ScopedThreadRef, ThreadArtifactSummary } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { Clock3Icon, PackageIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";

import { useAssetUrl } from "~/assets/assetUrls";
import { cn } from "~/lib/utils";
import { threadArtifactEnvironment } from "~/state/threadArtifacts";
import { MenuItem, MenuSeparator } from "~/components/ui/menu";

function ResolvedEnvironmentArtifactIcon(props: {
  readonly environmentId: ScopedThreadRef["environmentId"];
  readonly resource: AssetResource;
}) {
  const iconUrl = useAssetUrl(props.environmentId, props.resource);
  return iconUrl ? (
    <img className="size-5 shrink-0 rounded-sm" src={iconUrl} alt="" aria-hidden />
  ) : (
    <PackageIcon className="size-5 shrink-0" aria-hidden />
  );
}

export function EnvironmentArtifactIcon(props: {
  readonly threadRef: ScopedThreadRef;
  readonly summary: ThreadArtifactSummary;
}) {
  const resource = threadArtifactIconResource(props.summary);
  if (resource === null) {
    return <Clock3Icon className="size-5 shrink-0 text-muted-foreground" aria-hidden />;
  }
  return (
    <ResolvedEnvironmentArtifactIcon
      environmentId={props.threadRef.environmentId}
      resource={resource}
    />
  );
}

export interface ThreadArtifactShelfProps {
  readonly threadRef: ScopedThreadRef;
  readonly activeArtifactId: string | null;
  readonly onOpen: (
    target: ThreadArtifactSelectionTarget & { readonly summary: ThreadArtifactSummary },
  ) => void;
  /** Opens the dialog that requests a new artifact from the agent. */
  readonly onRequestNew?: () => void;
  /** Opens the dialog that deletes several artifacts at once. */
  readonly onDeleteMany?: () => void;
}

export function useArtifactList(threadRef: ScopedThreadRef) {
  const listAtom = useMemo(
    () =>
      threadArtifactEnvironment.list({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, includeArchived: true },
      }),
    [threadRef.environmentId, threadRef.threadId],
  );
  const result = useAtomValue(listAtom);
  return { result, list: Option.getOrNull(AsyncResult.value(result)) };
}

export function ThreadArtifactDeepLinkOpener(props: {
  readonly threadRef: ScopedThreadRef;
  readonly requestedArtifactId: string | null;
  readonly onOpen: ThreadArtifactShelfProps["onOpen"];
}) {
  const { list } = useArtifactList(props.threadRef);
  const { onOpen, requestedArtifactId, threadRef } = props;
  const openedKeyRef = useRef<string | null>(null);
  const key = requestedArtifactId
    ? `${threadRef.environmentId}:${threadRef.threadId}:${requestedArtifactId}`
    : null;

  useEffect(() => {
    if (!key) {
      openedKeyRef.current = null;
      return;
    }
    if (openedKeyRef.current === key) return;
    const summary = list?.artifacts.find(
      (entry) => entry.artifact.artifactId === requestedArtifactId,
    );
    if (!summary) return;
    openedKeyRef.current = key;
    onOpen({
      environmentId: threadRef.environmentId,
      artifactId: summary.artifact.artifactId,
      summary,
    });
  }, [key, list, onOpen, requestedArtifactId, threadRef.environmentId]);

  return null;
}

export function ThreadArtifactMenu(props: ThreadArtifactShelfProps) {
  const { result, list } = useArtifactList(props.threadRef);
  const artifacts = list?.artifacts ?? [];
  const newArtifactItem = props.onRequestNew ? (
    <MenuItem onClick={props.onRequestNew}>
      <PlusIcon />
      New artifact…
    </MenuItem>
  ) : null;

  if (result._tag === "Failure") {
    return (
      <>
        {newArtifactItem}
        {newArtifactItem ? <MenuSeparator /> : null}
        <MenuItem disabled>Artifacts unavailable</MenuItem>
      </>
    );
  }
  if (artifacts.length === 0 && result._tag === "Success") {
    return (
      <>
        {newArtifactItem}
        {newArtifactItem ? <MenuSeparator /> : null}
        <MenuItem disabled>No artifacts yet</MenuItem>
      </>
    );
  }
  if (artifacts.length === 0) {
    return (
      <>
        {newArtifactItem}
        {newArtifactItem ? <MenuSeparator /> : null}
        <MenuItem disabled>Loading artifacts…</MenuItem>
      </>
    );
  }

  const items = artifacts.map((summary) => {
    const artifact = summary.artifact;
    const archived = artifact.archivedAt !== null;
    const pending = isPendingThreadArtifact(artifact);
    const revising = isRevisingThreadArtifact(artifact);
    const active = props.activeArtifactId === artifact.artifactId;
    return (
      <MenuItem
        key={artifact.artifactId}
        className={cn("h-auto min-w-0 py-2", active && "bg-accent", archived && "opacity-65")}
        aria-current={active ? "page" : undefined}
        onClick={() =>
          props.onOpen({
            environmentId: props.threadRef.environmentId,
            artifactId: artifact.artifactId,
            summary,
          })
        }
      >
        <EnvironmentArtifactIcon threadRef={props.threadRef} summary={summary} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-xs font-medium">{artifact.title}</span>
          <span className="block truncate text-[10px] text-muted-foreground">
            {pending
              ? "Work in progress"
              : revising
                ? `Revising · revision ${artifact.currentRevision}`
                : `${archived ? "Archived" : artifact.kind} · revision ${artifact.currentRevision}`}
          </span>
        </span>
      </MenuItem>
    );
  });
  return (
    <>
      {newArtifactItem}
      {newArtifactItem ? <MenuSeparator /> : null}
      {items}
      {props.onDeleteMany !== undefined ? (
        <>
          <MenuSeparator />
          <MenuItem variant="destructive" onClick={props.onDeleteMany}>
            <Trash2Icon />
            Delete artifacts…
          </MenuItem>
        </>
      ) : null}
    </>
  );
}
