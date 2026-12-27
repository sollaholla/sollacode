import { setActivePreviewTab, useThreadPreviewState } from "~/previewStateStore";
import { useRightPanelStore } from "~/rightPanelStore";
/**
 * The chip for a chat, project, or environment mention: `[Title](solla://…)` in
 * the composer and in a sent message.
 *
 * Titles can run to a sentence, so the chip has a fixed cap and truncates; the
 * full title lives in the tooltip. The title is read live from the store by id,
 * so a renamed chat or computer shows its new name, and falls back to the link
 * text when this device does not know it.
 */
import type {
  EnvironmentId,
  ProjectId,
  ScopedProjectRef,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import type { ComposerReference } from "@t3tools/shared/composerReferences";
import { formatEnvironmentReferenceDetail } from "@t3tools/shared/composerReferenceSearch";
import { serializeComposerReferenceLink } from "@t3tools/shared/composerTrigger";
import { formatPreviousThreadTitlesTooltip } from "@t3tools/shared/threadTitleAliases";
import { Link } from "@tanstack/react-router";
import { BoxIcon, FolderIcon, GlobeIcon, MessageCircleIcon, ServerIcon } from "lucide-react";
import { useMemo } from "react";

import { cn } from "~/lib/utils";
import { collapseSenderSideChats } from "../../lib/senderThreadNavigation";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useProject, useThreadShell } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import {
  CHAT_INLINE_CHIP_CLASS_NAME,
  COMPOSER_INLINE_CHIP_CLASS_NAME,
} from "../composerInlineChip";

/**
 * A long title stops here and ends in an ellipsis instead of filling the line.
 *
 * In the composer, the chip sits inside an auto-sized `inline-flex max-w-full`
 * Lexical decorator wrapper. A percentage inside `min(100%, 15rem)` is treated
 * as indefinite during CSS intrinsic sizing, inflating the wrapper to the
 * untruncated text width and leaving a blank gap after the chip. A definite
 * cap (`max-w-60`) avoids that cycle while the outer wrapper's `max-w-full`
 * and this chip's `min-w-0` still shrink on narrower viewports.
 */
const COMPOSER_REFERENCE_CHIP_WIDTH_CLASS_NAME = "max-w-60";
const CHAT_REFERENCE_CHIP_WIDTH_CLASS_NAME = "max-w-[min(100%,15rem)]";

export const COMPOSER_REFERENCE_CHIP_CLASS_NAME = cn(
  COMPOSER_INLINE_CHIP_CLASS_NAME,
  COMPOSER_REFERENCE_CHIP_WIDTH_CLASS_NAME,
);

export const CHAT_REFERENCE_CHIP_CLASS_NAME = cn(
  CHAT_INLINE_CHIP_CLASS_NAME,
  CHAT_REFERENCE_CHIP_WIDTH_CLASS_NAME,
  // `chat-markdown-file-link` opts out of the markdown link colour and
  // dotted hover underline, so the chip reads like a file chip.
  "chat-markdown-file-link relative cursor-pointer transition-colors hover:border-border hover:bg-accent/70 pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11",
);

export interface ResolvedReference {
  readonly kind: ComposerReference["kind"];
  /** The live title when known, else the link text. */
  readonly title: string;
  /** Where the chip leads: the chat to open. Null for projects and unknown chats. */
  readonly threadRef: ScopedThreadRef | null;
  /** A second line for the tooltip: the chat's project, or the project's folder. */
  readonly detail: string | null;
  readonly known: boolean;
}

/**
 * Looks the reference up in this device's store. A reference without its own
 * `environmentId` lives where the message was written.
 */
export function useResolvedReference(
  reference: ComposerReference,
  label: string,
  contextEnvironmentId: EnvironmentId | null,
): ResolvedReference {
  const environmentId = (reference.environmentId ?? contextEnvironmentId) as EnvironmentId | null;
  const threadRef = useMemo<ScopedThreadRef | null>(
    () =>
      reference.kind === "chat" && environmentId
        ? { environmentId, threadId: reference.id as ThreadId }
        : null,
    [environmentId, reference.id, reference.kind],
  );
  const thread = useThreadShell(threadRef);
  const projectRef = useMemo<ScopedProjectRef | null>(() => {
    if (!environmentId) return null;
    if (reference.kind === "project") {
      return { environmentId, projectId: reference.id as ProjectId };
    }
    return thread ? { environmentId, projectId: thread.projectId } : null;
  }, [environmentId, reference.id, reference.kind, thread]);
  const project = useProject(projectRef);
  const environment = useEnvironment(
    reference.kind === "environment" ? (reference.id as EnvironmentId) : null,
  );

  if (reference.kind === "artifact" || reference.kind === "tab") {
    const detail = reference.kind === "artifact" ? "Artifact" : "Browser tab";
    return {
      kind: reference.kind,
      title: label.trim() || detail,
      threadRef: null,
      detail,
      known: false,
    };
  }

  const fallbackTitle =
    label.trim() ||
    (reference.kind === "chat" ? "Chat" : reference.kind === "project" ? "Project" : "Environment");
  if (reference.kind === "chat") {
    const aliasLine = formatPreviousThreadTitlesTooltip(thread?.previousTitles);
    const location = thread ? (project ? `Chat in ${project.title}` : "Chat") : null;
    return {
      kind: "chat",
      title: thread?.title ?? fallbackTitle,
      threadRef: thread ? threadRef : null,
      detail: location
        ? aliasLine
          ? `${location} · ${aliasLine}`
          : location
        : "Chat not found on this device",
      known: thread !== null,
    };
  }
  if (reference.kind === "environment") {
    return {
      kind: "environment",
      title: environment?.label ?? fallbackTitle,
      threadRef: null,
      detail: environment
        ? formatEnvironmentReferenceDetail({
            isCurrent:
              contextEnvironmentId !== null && environment.environmentId === contextEnvironmentId,
            platformOs: environment.serverConfig?.environment.platform.os,
            phase: environment.connection.phase,
          })
        : "Environment not connected on this device",
      known: environment !== null,
    };
  }
  return {
    kind: "project",
    title: project?.title ?? fallbackTitle,
    threadRef: null,
    detail: project ? project.workspaceRoot : "Project not found on this device",
    known: project !== null,
  };
}

export function ReferenceChipContent(props: {
  kind: ComposerReference["kind"];
  title: string;
  selectable?: boolean;
}) {
  const Icon = {
    chat: MessageCircleIcon,
    project: FolderIcon,
    environment: ServerIcon,
    artifact: BoxIcon,
    tab: GlobeIcon,
  }[props.kind];
  return (
    <>
      <Icon className="size-3.5 shrink-0 opacity-75" aria-hidden />
      <span className={cn("min-w-0 truncate leading-tight", !props.selectable && "select-none")}>
        {props.title}
      </span>
    </>
  );
}

export function ReferenceChipTooltipBody(props: {
  resolved: ResolvedReference;
  /** Say the chip opens the chat; true where it is a link (sent messages). */
  openHint?: boolean;
}) {
  return (
    <span className="flex max-w-80 flex-col gap-0.5 py-0.5">
      <span className="font-medium text-foreground wrap-anywhere">{props.resolved.title}</span>
      {props.resolved.detail ? (
        <span
          className={cn(
            "text-muted-foreground wrap-anywhere",
            props.resolved.kind === "project" && props.resolved.known && "font-mono text-caption",
          )}
        >
          {props.resolved.detail}
        </span>
      ) : null}
      {props.openHint && props.resolved.threadRef ? (
        <span className="text-muted-foreground/80">Click to open</span>
      ) : null}
    </span>
  );
}

/**
 * A chat or project mention in a rendered message. A chat this device knows
 * opens on click; anything else is a plain chip with the tooltip.
 */
export function MarkdownReferenceLink(props: {
  reference: ComposerReference;
  /** The link text as written: the title when the mention was made. */
  label: string;
  /** Where the message lives; a mention without its own environment is there. */
  routeRef: ScopedThreadRef | null;
}) {
  const resolved = useResolvedReference(
    props.reference,
    props.label,
    props.routeRef?.environmentId ?? null,
  );
  // Copying the message out keeps the mention as a link the composer reads.
  const markdown = serializeComposerReferenceLink(resolved.title, props.reference);
  const content = (
    <ReferenceChipContent kind={props.reference.kind} title={resolved.title} selectable />
  );
  const environmentId = (props.reference.environmentId ?? props.routeRef?.environmentId) as
    | EnvironmentId
    | undefined;
  const resourceOwner =
    environmentId && props.reference.threadId
      ? { environmentId, threadId: props.reference.threadId as ThreadId }
      : null;
  const tab = useThreadPreviewState(props.reference.kind === "tab" ? resourceOwner : null).sessions[
    props.reference.id
  ];
  const target = resolved.threadRef;
  const trigger =
    props.reference.kind === "artifact" && resourceOwner ? (
      <Link
        to="/$environmentId/$threadId"
        params={resourceOwner}
        search={{ artifact: props.reference.id }}
        className={CHAT_REFERENCE_CHIP_CLASS_NAME}
        data-markdown-copy={markdown}
        data-reference-kind={props.reference.kind}
        onClick={(event) => event.stopPropagation()}
      >
        {content}
      </Link>
    ) : props.reference.kind === "tab" && resourceOwner && tab ? (
      <Link
        to="/$environmentId/$threadId"
        params={resourceOwner}
        className={CHAT_REFERENCE_CHIP_CLASS_NAME}
        data-markdown-copy={markdown}
        data-reference-kind={props.reference.kind}
        onClick={(event) => {
          event.stopPropagation();
          if (
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          useRightPanelStore.getState().openBrowser(resourceOwner, props.reference.id);
          setActivePreviewTab(resourceOwner, props.reference.id);
        }}
      >
        {content}
      </Link>
    ) : target ? (
      <Link
        to="/$environmentId/$threadId"
        params={target}
        className={CHAT_REFERENCE_CHIP_CLASS_NAME}
        data-markdown-copy={markdown}
        data-reference-kind={props.reference.kind}
        onClick={(event) => {
          event.stopPropagation();
          if (
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          collapseSenderSideChats(props.routeRef, target);
        }}
      >
        {content}
      </Link>
    ) : (
      <span
        className={cn(CHAT_REFERENCE_CHIP_CLASS_NAME, "cursor-default")}
        data-markdown-copy={markdown}
        data-reference-kind={props.reference.kind}
      >
        {content}
      </span>
    );

  return (
    <Tooltip>
      <TooltipTrigger render={trigger} />
      <TooltipPopup side="top" align="start">
        <ReferenceChipTooltipBody resolved={resolved} openHint />
      </TooltipPopup>
    </Tooltip>
  );
}
