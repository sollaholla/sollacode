import { type AssetResource, EventId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import {
  isWorkspaceAudioPreviewPath,
  isWorkspaceImagePreviewPath,
  isWorkspacePdfPreviewPath,
  isWorkspaceVideoPreviewPath,
  workspaceVideoMimeType,
} from "@t3tools/shared/filePreview";
import { ExternalLinkIcon, LoaderCircle } from "lucide-react";
import * as Schema from "effect/Schema";
import { useEffect, useMemo, useState } from "react";

import { useAssetUrlState } from "~/assets/assetUrls";
import ChatMarkdown from "~/components/ChatMarkdown";
import { detectCodeLanguage } from "~/components/code/languageRegistry";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { cn } from "~/lib/utils";
import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import {
  DEFAULT_RENDER_MARKDOWN,
  isMarkdownPreviewFile,
  RENDER_MARKDOWN_STORAGE_KEY,
} from "./filePreviewMode";
import { InlinePdfObject } from "./InlinePdfObject";

/** Past this a text file is not read into the page; the link still opens it. */
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
/** Highlighting a very long file stalls a phone; past this it shows as plain text. */
const MAX_HIGHLIGHTED_BYTES = 128 * 1024;

type TextState =
  | { readonly _tag: "Loading" }
  | { readonly _tag: "Text"; readonly text: string }
  | { readonly _tag: "TooLarge"; readonly bytes: number | null }
  | { readonly _tag: "Binary" }
  | { readonly _tag: "Folder" }
  | { readonly _tag: "Failure" };

function fileName(path: string): string {
  return path.split(/[\\/]/u).at(-1) || path;
}

function directoryOf(path: string): string | undefined {
  const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return index > 0 ? path.slice(0, index) : undefined;
}

/** A fence longer than any backtick run in the text, so it cannot close early. */
function fencedCodeBlock(text: string, language: string): string {
  const longestRun = Math.max(2, ...Array.from(text.matchAll(/`+/gu), (match) => match[0].length));
  const fence = "`".repeat(longestRun + 1);
  return `${fence}${language}\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
}

/**
 * Reads a file's text through its signed link. The host's file viewer serves
 * text as `text/plain` (HTML and SVG included) and sniffs unknown files, so
 * the content type decides whether this is text at all.
 */
function useHostFileText(url: string | null): TextState {
  const [state, setState] = useState<TextState>({ _tag: "Loading" });
  useEffect(() => {
    if (url === null) return;
    const controller = new AbortController();
    setState({ _tag: "Loading" });
    void (async () => {
      try {
        const response = await fetch(url, { signal: controller.signal, credentials: "omit" });
        if (!response.ok) {
          setState({ _tag: "Failure" });
          return;
        }
        const contentType = response.headers.get("content-type") ?? "";
        // File contents always come back as text/plain (HTML included); an
        // HTML page is the viewer's listing for a folder.
        if (/^text\/html/iu.test(contentType)) {
          void response.body?.cancel();
          setState({ _tag: "Folder" });
          return;
        }
        if (!/^text\/|^application\/(?:json|xml)/iu.test(contentType)) {
          void response.body?.cancel();
          setState({ _tag: "Binary" });
          return;
        }
        const declared = Number(response.headers.get("content-length"));
        if (Number.isFinite(declared) && declared > MAX_TEXT_BYTES) {
          void response.body?.cancel();
          setState({ _tag: "TooLarge", bytes: declared });
          return;
        }
        const buffer = await response.arrayBuffer();
        if (buffer.byteLength > MAX_TEXT_BYTES) {
          setState({ _tag: "TooLarge", bytes: buffer.byteLength });
          return;
        }
        setState({ _tag: "Text", text: new TextDecoder().decode(buffer) });
      } catch (cause) {
        if (controller.signal.aborted) return;
        void cause;
        setState({ _tag: "Failure" });
      }
    })();
    return () => controller.abort();
  }, [url]);
  return state;
}

function CenteredNote(props: { readonly children: React.ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-xs leading-relaxed text-muted-foreground">
      {props.children}
    </div>
  );
}

function Spinner() {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
      <LoaderCircle className="size-5 animate-spin" aria-label="Loading" />
    </div>
  );
}

function OpenLinkButton(props: { readonly url: string; readonly label?: string }) {
  return (
    <Button
      size="sm"
      variant="outline"
      onClick={() => window.open(props.url, "_blank", "noopener,noreferrer")}
    >
      <ExternalLinkIcon className="size-3.5" aria-hidden />
      {props.label ?? "Open in a new tab"}
    </Button>
  );
}

function HostTextPreview(props: {
  readonly threadRef: ScopedThreadRef;
  readonly path: string;
  readonly url: string;
  readonly renderMarkdown: boolean;
}) {
  const state = useHostFileText(props.url);
  const isMarkdown = isMarkdownPreviewFile(props.path);
  const language = useMemo(() => {
    const spec = detectCodeLanguage(props.path);
    return spec.id === "plaintext" ? "text" : spec.id;
  }, [props.path]);

  switch (state._tag) {
    case "Loading":
      return <Spinner />;
    case "Failure":
      return (
        <CenteredNote>
          Couldn’t read this file from its computer.
          <OpenLinkButton url={props.url} />
        </CenteredNote>
      );
    case "Binary":
      return (
        <CenteredNote>
          This file isn’t text, so it can’t be shown here.
          <OpenLinkButton url={props.url} />
        </CenteredNote>
      );
    case "Folder":
      return (
        <CenteredNote>
          This is a folder.
          <OpenLinkButton url={props.url} label="Browse it in a new tab" />
        </CenteredNote>
      );
    case "TooLarge":
      return (
        <CenteredNote>
          This file is too large to show here.
          <OpenLinkButton url={props.url} />
        </CenteredNote>
      );
    case "Text": {
      const markdownText =
        isMarkdown && props.renderMarkdown
          ? state.text
          : state.text.length <= MAX_HIGHLIGHTED_BYTES
            ? fencedCodeBlock(state.text, isMarkdown ? "markdown" : language)
            : null;
      return (
        <ScrollArea className="min-h-0 flex-1">
          {markdownText !== null ? (
            <ChatMarkdown
              text={markdownText}
              cwd={directoryOf(props.path)}
              threadRef={props.threadRef}
              className={cn(
                "mx-auto px-4 py-4",
                isMarkdown && props.renderMarkdown ? "max-w-4xl sm:px-6 sm:py-5" : "max-w-none",
              )}
            />
          ) : (
            <pre className="px-4 py-4 font-mono text-xs leading-relaxed whitespace-pre text-foreground">
              {state.text}
            </pre>
          )}
        </ScrollArea>
      );
    }
  }
}

/**
 * A file outside the project, shown in its own panel tab. It reads through the
 * host's signed file link, so a phone or another computer sees the file itself
 * rather than a browser tab streamed from the host.
 */
export default function HostFilePreview(props: {
  /** The panel's thread: its environment reads the file. */
  readonly threadRef: ScopedThreadRef;
  readonly path: string;
  /** The thread that named the file, which the host signs the link for. */
  readonly sourceThreadId: string;
  readonly sourceActivityId: string | null;
}) {
  const { threadRef, path, sourceThreadId, sourceActivityId } = props;
  const resource = useMemo<AssetResource>(
    () => ({
      _tag: "thread-file",
      threadId: ThreadId.make(sourceThreadId),
      path,
      ...(sourceActivityId ? { sourceActivityId: EventId.make(sourceActivityId) } : {}),
    }),
    [path, sourceActivityId, sourceThreadId],
  );
  const asset = useAssetUrlState(threadRef.environmentId, resource);
  // Links inside a rendered file belong to the chat that named it; Markdown
  // finds that chat's panel itself.
  const sourceThreadRef = useMemo<ScopedThreadRef>(
    () => ({ environmentId: threadRef.environmentId, threadId: ThreadId.make(sourceThreadId) }),
    [sourceThreadId, threadRef.environmentId],
  );
  const [renderMarkdown, setRenderMarkdown] = useLocalStorage(
    RENDER_MARKDOWN_STORAGE_KEY,
    DEFAULT_RENDER_MARKDOWN,
    Schema.Boolean,
  );
  const [mediaFailed, setMediaFailed] = useState(false);
  const isMarkdown = isMarkdownPreviewFile(path);
  const url = asset._tag === "Success" ? asset.url : null;

  let body: React.ReactNode;
  if (asset._tag === "Failure") {
    body = (
      <CenteredNote>
        {asset.notFound
          ? "This file no longer exists on its computer."
          : "This file can’t be opened from here."}
      </CenteredNote>
    );
  } else if (url === null) {
    body = <Spinner />;
  } else if (mediaFailed) {
    body = (
      <CenteredNote>
        This file can’t be played or shown here.
        <OpenLinkButton url={url} />
      </CenteredNote>
    );
  } else if (isWorkspaceImagePreviewPath(path) && !/\.svg$/iu.test(path)) {
    // SVG is excluded: the host serves it as text (it can carry script), so it
    // shows as its source below.
    body = (
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
        <img
          src={url}
          alt={fileName(path)}
          className="max-h-full max-w-full object-contain"
          onError={() => setMediaFailed(true)}
        />
      </div>
    );
  } else if (isWorkspaceVideoPreviewPath(path)) {
    const mimeType = workspaceVideoMimeType(path);
    body = (
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-black/80 p-4">
        <video
          className="max-h-full max-w-full object-contain"
          controls
          playsInline
          preload="metadata"
          onError={() => setMediaFailed(true)}
        >
          <source src={url} {...(mimeType ? { type: mimeType } : {})} />
        </video>
      </div>
    );
  } else if (isWorkspaceAudioPreviewPath(path)) {
    body = (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <audio
          className="w-full max-w-md"
          controls
          src={url}
          onError={() => setMediaFailed(true)}
        />
      </div>
    );
  } else if (isWorkspacePdfPreviewPath(path)) {
    body = (
      <InlinePdfObject
        url={url}
        ariaLabel={path}
        className="min-h-0 w-full flex-1"
        loadingFallback={
          <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
            <LoaderCircle className="size-5 animate-spin" />
          </div>
        }
      >
        <CenteredNote>
          This PDF can’t be displayed here.
          <OpenLinkButton url={url} />
        </CenteredNote>
      </InlinePdfObject>
    );
  } else {
    body = (
      <HostTextPreview
        threadRef={sourceThreadRef}
        path={path}
        url={url}
        renderMarkdown={renderMarkdown}
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex min-h-9 shrink-0 items-center gap-2 border-b border-border/60 px-3 py-1.5">
        <span
          className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground"
          title={path}
        >
          {path}
        </span>
        {isMarkdown && url !== null && !mediaFailed ? (
          <Button
            size="xs"
            variant="outline"
            aria-pressed={!renderMarkdown}
            onClick={() => setRenderMarkdown(!renderMarkdown)}
          >
            {renderMarkdown ? "Raw" : "Rendered"}
          </Button>
        ) : null}
        {url !== null ? (
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Open in a new tab"
            title="Open in a new tab"
            onClick={() => window.open(url, "_blank", "noopener,noreferrer")}
          >
            <ExternalLinkIcon className="size-3.5" aria-hidden />
          </Button>
        ) : null}
      </div>
      {body}
    </div>
  );
}
