import { useAtomValue } from "@effect/atom-react";
import {
  isExecutableInspectionUnavailable,
  isExecutableInspectionWorkspaceRestricted,
} from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  EventId,
  ExecutableInspection,
  MessageId,
  ScopedThreadRef,
  ServerProviderSkill,
} from "@t3tools/contracts";
import { isComposerReferenceHref } from "@t3tools/shared/composerReferences";
import { isWorkspaceImagePreviewPath } from "@t3tools/shared/filePreview";
import { hasExecutableFileName } from "@t3tools/shared/fileView";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/unstable/reactivity";
import {
  type ClipboardEvent as ReactClipboardEvent,
  memo,
  useCallback,
  useMemo,
  useState,
} from "react";
import type { Options as ReactMarkdownOptions } from "react-markdown";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";

import { resolveAssetUrl, resolveDisplayAssetUrl, withAssetRevision } from "../assets/assetUrls";
import { findBareFilePaths, remarkBareFilePaths, uniqueBareFilePaths } from "~/barePathLinks";
import {
  BrowserPreviewUnavailableError,
  isBrowserPreviewFile,
  openFileInPreview,
  openThreadFileInPreview,
  openUrlInPreview,
} from "../browser/openFileInPreview";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { useOpenInPreferredEditor } from "../editorPreferences";
import { fileViewHref } from "~/fileViewHref";
import { useArtifactLinkOpener } from "../hooks/useArtifactLinkOpener";
import { useTheme } from "../hooks/useTheme";
import { useHostPathExistence } from "~/hostPathExistence";
import { fnv1a32 } from "../lib/diffRendering";
import { cn } from "../lib/utils";
import { readLocalApi } from "../localApi";
import { chatMarkdownClipboardPayload } from "../markdown-clipboard";
import {
  preserveMarkdownFileLinkHref,
  resolveInlineCodeFileLinkMeta,
  resolveMarkdownFileLinkMeta,
  rewriteMarkdownFileUriHref,
  type MarkdownFileLinkMeta,
} from "../markdown-links";
import { isPreviewSupportedInRuntime } from "../previewStateStore";
import { RenderErrorBoundary } from "./RenderErrorBoundary";
import type { LeadingProviderSlashCommand } from "../providerSlashCommands";
import { useRightPanelStore } from "../rightPanelStore";
import { assetEnvironment } from "../state/assets";
import { useActiveEnvironmentId } from "../state/entities";
import { useEnvironment, usePrimaryEnvironmentId } from "../state/environments";
import { filesystemEnvironment } from "../state/filesystem";
import { previewEnvironment } from "../state/preview";
import { serverEnvironment } from "../state/server";
import { usePreparedConnection } from "../state/session";
import { shellEnvironment } from "../state/shell";
import { useAtomCommand } from "../state/use-atom-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
import { useExpandedImagePreviewController } from "./chat/ExpandedImagePreview";
import { openExternalLinkDirectly } from "./chat/externalLinkContextMenu";
import { canPreviewHostFileNatively } from "./chat/linkedFileBehavior";
import {
  isRemoteImageReferenceContext,
  resolveImageReferenceAssetPath,
  shouldOpenImageReferenceInFullScreen,
} from "./chat/mobileImageViewer";
import { RunExecutableDialog } from "./chat/RunExecutableDialog";
import { useStableEditorList } from "./chat/useStableEditorList";
import { useStableLowContextWarningAction } from "./chat/useStableLowContextWarningAction";
import {
  CHAT_MARKDOWN_COMPONENTS,
  ChatMarkdownRenderContext,
  type ChatMarkdownRenderContextValue,
} from "./markdown/chatMarkdownComponents";
import { MarkdownFileLink } from "./markdown/MarkdownFileLink";
import {
  buildFileLinkParentSuffixByPath,
  CHAT_MARKDOWN_REMARK_PLUGINS,
  CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS,
  EMPTY_MARKDOWN_SKILLS,
  extractInlineCodeSpans,
  extractMarkdownLinkHrefs,
  findMinMarkdownHeadingLevel,
  normalizeMarkdownLinkHrefKey,
  orderedListGutterStyle,
  remarkLowContextWarnings,
  reportMarkdownActionFailure,
  useChatMarkdownRehypePlugins,
  useStableLeadingSlashCommand,
  useStableMarkdownSkills,
  useStableScopedThreadRef,
} from "./markdown/markdownPlugins";
import { stackedThreadToast, toastManager } from "./ui/toast";

export { orderedListGutterStyle };

interface ChatMarkdownProps {
  text: string;
  cwd: string | undefined;
  environmentId?: EnvironmentId | undefined;
  threadRef?: ScopedThreadRef | undefined;
  onTaskListChange?: ((input: { markerOffset: number; checked: boolean }) => void) | undefined;
  isStreaming?: boolean;
  assetRevision?: string;
  sourceMessageId?: MessageId;
  sourceActivityId?: EventId;
  skills?: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  /** A user message's leading provider slash command, drawn as a tappable link. */
  leadingSlashCommand?: LeadingProviderSlashCommand | null;
  className?: string;
  /** Treat single newlines as hard breaks — chat-style user input. */
  lineBreaks?: boolean;
  /** Lowest HTML heading level (`<h1>`–`<h6>`) to emit for normalized headings. Defaults to `2`. */
  minSemanticHeadingLevel?: 1 | 2 | 3 | 4 | 5 | 6 | undefined;
  lowContextWarningAction?:
    | {
        readonly onCompactAndContinue: () => void;
        readonly busy: boolean;
      }
    | undefined;
}

function ChatMarkdown({
  text,
  cwd,
  environmentId: environmentIdProp,
  threadRef: threadRefProp,
  onTaskListChange,
  isStreaming = false,
  assetRevision,
  sourceMessageId,
  sourceActivityId,
  skills: skillsProp = EMPTY_MARKDOWN_SKILLS,
  leadingSlashCommand: leadingSlashCommandProp = null,
  className,
  lineBreaks = false,
  minSemanticHeadingLevel = 2,
  lowContextWarningAction: lowContextWarningActionProp,
}: ChatMarkdownProps) {
  // Callers rebuild these two props on renders that have nothing to do with
  // this message: the timeline re-creates its shared row state whenever any
  // input moves, and a click in the transcript is enough. Every fresh
  // identity invalidated the components map below, so react-markdown saw new
  // component types and REMOUNTED every node of every message -- and the text
  // the user had just selected was gone the moment they released the mouse.
  // Pin both to their content so only a real change reaches the memo.
  const threadRef = useStableScopedThreadRef(threadRefProp);
  const skills = useStableMarkdownSkills(skillsProp);
  const leadingSlashCommand = useStableLeadingSlashCommand(leadingSlashCommandProp);
  const lowContextWarningAction = useStableLowContextWarningAction(lowContextWarningActionProp);
  const themeState = useTheme();
  const { resolvedTheme } = themeState;
  const expandedImagePreviewController = useExpandedImagePreviewController();
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
  });
  const openPreview = useAtomCommand(previewEnvironment.open, {
    reportFailure: false,
  });
  const explicitEnvironmentId = environmentIdProp ?? threadRef?.environmentId ?? null;
  const preparedConnection = usePreparedConnection(explicitEnvironmentId);
  const activeEnvironmentId = useActiveEnvironmentId();
  const environmentId = explicitEnvironmentId ?? activeEnvironmentId;
  const inspectExecutable = useAtomCommand(shellEnvironment.inspectExecutable, {
    reportFailure: false,
  });
  const [executable, setExecutable] = useState<Exclude<
    ExecutableInspection,
    { kind: "ordinary" }
  > | null>(null);
  const inspectBeforeOpen = useCallback(
    async (path: string) => {
      if (!environmentId) return false;
      const result = await inspectExecutable({
        environmentId,
        input: {
          path,
          ...(threadRef ? { threadId: threadRef.threadId } : {}),
          ...(sourceActivityId ? { sourceActivityId } : {}),
        },
      });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return false;
        const failure = squashAtomCommandFailure(result);
        const olderHost = isExecutableInspectionUnavailable(failure);
        const workspaceRestricted = isExecutableInspectionWorkspaceRestricted(failure);
        if ((olderHost || workspaceRestricted) && !hasExecutableFileName(path)) return true;
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title:
              olderHost || workspaceRestricted
                ? "Update the host to open this executable"
                : "Unable to check file type on the host",
          }),
        );
        return false;
      }
      if (result.value.kind === "ordinary") return true;
      setExecutable(result.value);
      return false;
    },
    [environmentId, inspectExecutable, sourceActivityId, threadRef],
  );
  const { resolveArtifactLink, openArtifactLink } = useArtifactLinkOpener(environmentId);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const threadEnvironment = useEnvironment(explicitEnvironmentId);
  const fileEnvironment = useEnvironment(environmentId);
  const threadEnvironmentTarget = threadEnvironment?.entry.target;
  const threadEnvironmentKind =
    threadEnvironmentTarget === undefined
      ? "unknown"
      : threadEnvironmentTarget._tag === "PrimaryConnectionTarget"
        ? "primary"
        : isDesktopLocalConnectionTarget(threadEnvironmentTarget)
          ? "desktop-local"
          : "remote";
  const isRemoteThread = isRemoteImageReferenceContext({
    hasThreadContext: threadRef !== undefined,
    isDesktopRuntime: typeof window !== "undefined" && window.desktopBridge !== undefined,
    environmentKind: threadEnvironmentKind,
    differsFromPrimaryEnvironment:
      threadRef !== undefined &&
      primaryEnvironmentId !== null &&
      threadRef.environmentId !== primaryEnvironmentId,
  });
  const canRevealFileOnThisDevice =
    typeof window !== "undefined" &&
    window.desktopBridge !== undefined &&
    fileEnvironment?.entry.target._tag === "PrimaryConnectionTarget";
  const imageAssetRevision = assetRevision ?? String(fnv1a32(text));
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const availableEditors = useStableEditorList(serverConfig?.availableEditors);
  const sollaToolMentions = serverConfig?.sollaToolMentions;
  const openInPreferredEditor = useOpenInPreferredEditor(environmentId, availableEditors);
  const { diffThemeName } = themeState;
  // Bare paths in prose and heuristic inline-code paths (`in/above.png`,
  // `src/app.ts`) become clickable chips only once the host confirms they
  // exist, so shorthands and not-yet-created filenames stay plain code instead
  // of turning into broken file/image preview chips.
  const bareFilePathMatches = useMemo(() => findBareFilePaths(text), [text]);
  const bareFilePathCandidates = useMemo(
    () => uniqueBareFilePaths(bareFilePathMatches),
    [bareFilePathMatches],
  );
  const candidateInlineCodeFileLinkMetaByText = useMemo(() => {
    const metaByText = new Map<string, MarkdownFileLinkMeta>();
    for (const span of extractInlineCodeSpans(text)) {
      if (metaByText.has(span)) continue;
      const meta = resolveInlineCodeFileLinkMeta(span, cwd);
      if (meta) {
        metaByText.set(span, meta);
      }
    }
    return metaByText;
  }, [cwd, text]);
  const hostPathCandidates = useMemo(() => {
    if (candidateInlineCodeFileLinkMetaByText.size === 0) return bareFilePathCandidates;
    const unique = new Set(bareFilePathCandidates);
    for (const meta of candidateInlineCodeFileLinkMetaByText.values()) {
      unique.add(meta.filePath);
    }
    return [...unique];
  }, [bareFilePathCandidates, candidateInlineCodeFileLinkMetaByText]);
  const probeHostPaths = useAtomCommand(filesystemEnvironment.pathsExistNow, {
    reportFailure: false,
  });
  const hostPathKinds = useHostPathExistence(
    environmentId ?? null,
    hostPathCandidates,
    !isStreaming,
    probeHostPaths,
  );
  const verifiedBareFilePaths = useMemo(() => {
    const verified = new Set<string>();
    for (const candidate of bareFilePathCandidates) {
      const kind = hostPathKinds.get(candidate);
      if (kind === "file" || kind === "directory") verified.add(candidate);
    }
    return verified;
  }, [bareFilePathCandidates, hostPathKinds]);
  const bareFileLinkHrefs = useMemo(() => {
    const hrefs = new Set<string>();
    for (const match of bareFilePathMatches) {
      if (verifiedBareFilePaths.has(match.path))
        hrefs.add(normalizeMarkdownLinkHrefKey(match.href));
    }
    return hrefs;
  }, [bareFilePathMatches, verifiedBareFilePaths]);
  const markdownFileLinkMetaByHref = useMemo(() => {
    const metaByHref = new Map<
      string,
      NonNullable<ReturnType<typeof resolveMarkdownFileLinkMeta>>
    >();
    for (const href of [...extractMarkdownLinkHrefs(text), ...bareFileLinkHrefs]) {
      const normalizedHref = normalizeMarkdownLinkHrefKey(href);
      if (metaByHref.has(normalizedHref)) continue;
      const meta = resolveMarkdownFileLinkMeta(normalizedHref, cwd);
      if (meta) {
        metaByHref.set(normalizedHref, meta);
      }
    }
    return metaByHref;
  }, [bareFileLinkHrefs, cwd, text]);
  const inlineCodeFileLinkMetaByText = useMemo(() => {
    if (environmentId === null) return candidateInlineCodeFileLinkMetaByText;
    const verified = new Map<string, MarkdownFileLinkMeta>();
    for (const [span, meta] of candidateInlineCodeFileLinkMetaByText) {
      const kind = hostPathKinds.get(meta.filePath);
      if (kind === "file" || kind === "directory") {
        verified.set(span, meta);
      }
    }
    return verified;
  }, [candidateInlineCodeFileLinkMetaByText, environmentId, hostPathKinds]);
  const fileLinkParentSuffixByPath = useMemo(() => {
    const filePaths = [
      ...[...markdownFileLinkMetaByHref.values()].map((meta) => meta.filePath),
      ...[...inlineCodeFileLinkMetaByText.values()].map((meta) => meta.filePath),
    ];
    return buildFileLinkParentSuffixByPath(filePaths);
  }, [inlineCodeFileLinkMetaByText, markdownFileLinkMetaByHref]);
  const markdownUrlTransform = useCallback(
    (href: string) =>
      (isComposerReferenceHref(href) ? href : null) ??
      rewriteMarkdownFileUriHref(href) ??
      preserveMarkdownFileLinkHref(href, cwd) ??
      defaultUrlTransform(href),
    [cwd],
  );
  const remarkPlugins = useMemo<NonNullable<ReactMarkdownOptions["remarkPlugins"]>>(() => {
    const base = lineBreaks
      ? CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS
      : CHAT_MARKDOWN_REMARK_PLUGINS;
    const withWarnings = lowContextWarningAction ? [...base, remarkLowContextWarnings] : base;
    return verifiedBareFilePaths.size > 0
      ? [...withWarnings, [remarkBareFilePaths, { verified: verifiedBareFilePaths }] as const]
      : withWarnings;
  }, [lineBreaks, lowContextWarningAction, verifiedBareFilePaths]);
  // Re-emit highlighted content as markdown so copying out of the rendered
  // view keeps links, emphasis, lists, and code fences intact.
  const handleCopy = useCallback((event: ReactClipboardEvent<HTMLDivElement>) => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !event.clipboardData) return;
    const payload = chatMarkdownClipboardPayload(selection);
    if (!payload) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", payload.text);
    event.clipboardData.setData("text/html", payload.html);
  }, []);
  const openExternalLinkInPreview = useCallback(
    (url: string) => {
      if (openArtifactLink(url)) return Promise.resolve(AsyncResult.success(undefined));
      if (!threadRef) {
        return Promise.resolve(
          AsyncResult.failure<void, BrowserPreviewUnavailableError>(
            Cause.fail(
              new BrowserPreviewUnavailableError({
                message: "Thread context is unavailable.",
              }),
            ),
          ),
        );
      }
      return openUrlInPreview({ threadRef, url, openPreview });
    },
    [openArtifactLink, openPreview, threadRef],
  );
  const openExternalMarkdownLink = useCallback(
    (href: string) => {
      if (openArtifactLink(href)) return;
      const api = readLocalApi();
      if (!api) return;
      void openExternalLinkDirectly({
        href,
        openExternal: (target) => api.shell.openExternal(target),
        hostPreview: {
          isRemoteClient: isRemoteThread,
          open: async (target) => {
            const result = await openExternalLinkInPreview(target);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              throw squashAtomCommandFailure(result);
            }
          },
        },
        reportFailure: (cause) => {
          reportMarkdownActionFailure({ operation: "open-link-external", target: href }, cause);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Unable to open link",
              description: cause instanceof Error ? cause.message : "An error occurred.",
            }),
          );
        },
      });
    },
    [isRemoteThread, openArtifactLink, openExternalLinkInPreview],
  );
  const openMarkdownFileInPreview = useCallback(
    (path: string, panelThreadRef?: ScopedThreadRef) => {
      if (!threadRef || preparedConnection._tag === "None") {
        return Promise.resolve(
          AsyncResult.failure<void, BrowserPreviewUnavailableError>(
            Cause.fail(
              new BrowserPreviewUnavailableError({
                message: "Environment is not connected.",
              }),
            ),
          ),
        );
      }
      return openFileInPreview({
        threadRef,
        panelThreadRef,
        filePath: path,
        httpBaseUrl: preparedConnection.value.httpBaseUrl,
        createAssetUrl,
        openPreview,
      });
    },
    [createAssetUrl, openPreview, preparedConnection, threadRef],
  );
  const openMarkdownHostFileInPreview = useCallback(
    (filePath: string, panelThreadRef?: ScopedThreadRef) => {
      // Readable files open in the panel's own viewer, which reads them over
      // the signed link: no browser tab pointed at the host, and it works the
      // same from a phone or another computer.
      if (threadRef && canPreviewHostFileNatively(filePath)) {
        useRightPanelStore.getState().openHostFile(panelThreadRef ?? threadRef, filePath, {
          threadId: threadRef.threadId,
          activityId: sourceActivityId ?? null,
        });
        return Promise.resolve(
          AsyncResult.success<void, BrowserPreviewUnavailableError>(undefined),
        );
      }
      if (!threadRef || preparedConnection._tag === "None") {
        return Promise.resolve(
          AsyncResult.failure<void, BrowserPreviewUnavailableError>(
            Cause.fail(
              new BrowserPreviewUnavailableError({
                message: "Environment is not connected.",
              }),
            ),
          ),
        );
      }
      return openThreadFileInPreview({
        threadRef,
        panelThreadRef,
        filePath,
        sourceActivityId,
        httpBaseUrl: preparedConnection.value.httpBaseUrl,
        createAssetUrl,
        openPreview,
      });
    },
    [createAssetUrl, openPreview, preparedConnection, sourceActivityId, threadRef],
  );
  const openFileFromHost = useCallback(
    (filePath: string) => {
      if (!threadRef) return;
      // A browser only allows a new tab during the tap itself, not after the wait for
      // the link. The desktop app hands the link to the system browser instead.
      const pendingTab = window.desktopBridge === undefined ? window.open("", "_blank") : null;
      void (async () => {
        try {
          if (preparedConnection._tag === "None") {
            throw new Error("Environment is not connected.");
          }
          const result = await createAssetUrl({
            environmentId: threadRef.environmentId,
            input: {
              resource: {
                _tag: "thread-file",
                threadId: threadRef.threadId,
                path: filePath,
                ...(sourceActivityId ? { sourceActivityId } : {}),
              },
            },
          });
          if (result._tag === "Failure") {
            if (isAtomCommandInterrupted(result)) {
              pendingTab?.close();
              return;
            }
            throw squashAtomCommandFailure(result);
          }
          const url = resolveAssetUrl(
            preparedConnection.value.httpBaseUrl,
            result.value.relativeUrl,
          );
          if (url === null) throw new Error("The host returned an unusable file link.");
          if (pendingTab !== null) {
            pendingTab.opener = null;
            pendingTab.location.href = url;
            return;
          }
          await readLocalApi()?.shell.openExternal(url);
        } catch (cause) {
          pendingTab?.close();
          reportMarkdownActionFailure(
            { operation: "open-file-from-host", target: filePath },
            cause,
          );
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Unable to open file",
              description: cause instanceof Error ? cause.message : "An error occurred.",
            }),
          );
        }
      })();
    },
    [createAssetUrl, preparedConnection, sourceActivityId, threadRef],
  );
  const openMarkdownImageInFullScreen = useCallback(
    (fileLinkMeta: MarkdownFileLinkMeta, assetPath: string) => {
      if (!expandedImagePreviewController || !threadRef) {
        return;
      }

      void (async () => {
        try {
          if (preparedConnection._tag === "None") {
            throw new Error("Environment is not connected.");
          }
          const assetResult = await createAssetUrl({
            environmentId: threadRef.environmentId,
            input: {
              resource: {
                _tag: "workspace-file",
                threadId: threadRef.threadId,
                path: assetPath,
                ...(sourceMessageId ? { sourceMessageId } : {}),
              },
            },
          });
          if (assetResult._tag === "Failure") {
            if (isAtomCommandInterrupted(assetResult)) return;
            throw squashAtomCommandFailure(assetResult);
          }
          const resolvedSrc = resolveDisplayAssetUrl(
            preparedConnection.value.httpBaseUrl,
            assetResult.value.relativeUrl,
          );
          if (resolvedSrc === null) {
            throw new Error("The environment returned an invalid asset URL.");
          }
          const src = withAssetRevision(resolvedSrc, imageAssetRevision);
          expandedImagePreviewController.open({
            images: [{ src, name: fileLinkMeta.displayPath }],
            index: 0,
          });
        } catch (cause) {
          reportMarkdownActionFailure(
            { operation: "open-image-in-full-screen", target: assetPath },
            cause,
          );
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Unable to preview image",
              description: cause instanceof Error ? cause.message : "An error occurred.",
            }),
          );
        }
      })();
    },
    [
      createAssetUrl,
      expandedImagePreviewController,
      imageAssetRevision,
      preparedConnection,
      sourceMessageId,
      threadRef,
    ],
  );
  const minHeadingLevel = useMemo(() => findMinMarkdownHeadingLevel(text), [text]);
  const renderFileLinkChip = useCallback(
    (fileLinkMeta: MarkdownFileLinkMeta, copyMarkdown: string, chipClassName?: string) => {
      const parentSuffix = fileLinkParentSuffixByPath.get(fileLinkMeta.filePath);
      const labelParts = [fileLinkMeta.basename];
      if (typeof parentSuffix === "string" && parentSuffix.length > 0) {
        labelParts.push(parentSuffix);
      }
      if (fileLinkMeta.line) {
        labelParts.push(
          `L${fileLinkMeta.line}${fileLinkMeta.column ? `:C${fileLinkMeta.column}` : ""}`,
        );
      }
      // Reached only by a browser following the link on its own (long-press
      // preview, open in new tab), and by a tap with nothing better to open.
      const viewHref = fileViewHref(
        preparedConnection._tag === "Some" ? preparedConnection.value.httpBaseUrl : null,
        fileLinkMeta.filePath,
      );
      const imageAssetPath = resolveImageReferenceAssetPath({
        filePath: fileLinkMeta.filePath,
        workspaceRelativePath: fileLinkMeta.workspaceRelativePath,
        isRemoteThread,
        hasSourceMessage: sourceMessageId !== undefined,
      });
      const onOpenImage = shouldOpenImageReferenceInFullScreen({
        isThinPortraitMobile: expandedImagePreviewController?.fullScreenMobile ?? false,
        isRemoteThread: isRemoteThread && isWorkspaceImagePreviewPath(fileLinkMeta.filePath),
        filePath: fileLinkMeta.filePath,
        assetPath: imageAssetPath,
        hasThreadContext: threadRef !== undefined,
        hasImageViewer: expandedImagePreviewController !== null,
      })
        ? () => openMarkdownImageInFullScreen(fileLinkMeta, imageAssetPath!)
        : undefined;

      return (
        <MarkdownFileLink
          href={viewHref ?? fileLinkMeta.targetPath}
          targetPath={fileLinkMeta.targetPath}
          iconPath={fileLinkMeta.filePath}
          displayPath={fileLinkMeta.displayPath}
          workspaceRelativePath={fileLinkMeta.workspaceRelativePath}
          line={fileLinkMeta.line}
          label={labelParts.join(" · ")}
          copyMarkdown={copyMarkdown}
          theme={resolvedTheme}
          threadRef={threadRef}
          canRevealOnThisDevice={canRevealFileOnThisDevice}
          onOpen={openInPreferredEditor}
          inspectBeforeOpen={inspectBeforeOpen}
          onOpenImage={onOpenImage}
          onOpenHostInPreview={
            threadRef &&
            (isPreviewSupportedInRuntime() || canPreviewHostFileNatively(fileLinkMeta.filePath))
              ? openMarkdownHostFileInPreview
              : undefined
          }
          onOpenFromHost={threadRef ? openFileFromHost : undefined}
          onOpenInBrowser={
            threadRef &&
            fileLinkMeta.workspaceRelativePath !== null &&
            isPreviewSupportedInRuntime() &&
            isBrowserPreviewFile(fileLinkMeta.filePath)
              ? (panelRef) => openMarkdownFileInPreview(fileLinkMeta.filePath, panelRef)
              : undefined
          }
          className={chipClassName}
        />
      );
    },
    [
      canRevealFileOnThisDevice,
      expandedImagePreviewController,
      fileLinkParentSuffixByPath,
      inspectBeforeOpen,
      isRemoteThread,
      openFileFromHost,
      openInPreferredEditor,
      openMarkdownFileInPreview,
      openMarkdownHostFileInPreview,
      openMarkdownImageInFullScreen,
      preparedConnection,
      resolvedTheme,
      sourceMessageId,
      threadRef,
    ],
  );
  const renderContextValue = useMemo<ChatMarkdownRenderContextValue>(
    () => ({
      text,
      cwd,
      environmentId: environmentId ?? null,
      threadRef,
      diffThemeName,
      resolvedTheme,
      isStreaming,
      minHeadingLevel,
      minSemanticHeadingLevel,
      skills,
      sollaToolMentions,
      leadingSlashCommand,
      lowContextWarningAction,
      onTaskListChange,
      markdownFileLinkMetaByHref,
      inlineCodeFileLinkMetaByText,
      bareFileLinkHrefs,
      resolveArtifactLink,
      openExternalMarkdownLink,
      openExternalLinkInPreview,
      renderFileLinkChip,
    }),
    [
      bareFileLinkHrefs,
      cwd,
      diffThemeName,
      environmentId,
      inlineCodeFileLinkMetaByText,
      isStreaming,
      leadingSlashCommand,
      lowContextWarningAction,
      markdownFileLinkMetaByHref,
      minHeadingLevel,
      minSemanticHeadingLevel,
      onTaskListChange,
      openExternalLinkInPreview,
      openExternalMarkdownLink,
      renderFileLinkChip,
      resolveArtifactLink,
      resolvedTheme,
      skills,
      sollaToolMentions,
      text,
      threadRef,
    ],
  );

  const rehypePlugins = useChatMarkdownRehypePlugins(text);

  return (
    <div
      className={cn(
        "chat-markdown w-full min-w-0 text-sm leading-relaxed text-foreground/80",
        className,
      )}
      onCopy={handleCopy}
    >
      <ChatMarkdownRenderContext.Provider value={renderContextValue}>
        <RenderErrorBoundary
          resetKey={text}
          fallback={<div className="whitespace-pre-wrap break-words">{text}</div>}
        >
          <ReactMarkdown
            remarkPlugins={remarkPlugins}
            rehypePlugins={rehypePlugins}
            components={CHAT_MARKDOWN_COMPONENTS}
            urlTransform={markdownUrlTransform}
          >
            {text}
          </ReactMarkdown>
        </RenderErrorBoundary>
      </ChatMarkdownRenderContext.Provider>
      {executable && environmentId && (
        <RunExecutableDialog
          key={executable.kind === "runnable" ? executable.confirmationId : executable.fileName}
          executable={executable}
          environmentId={environmentId}
          remote={!canRevealFileOnThisDevice}
          onClose={() => setExecutable(null)}
        />
      )}
    </div>
  );
}

export default memo(ChatMarkdown);
