import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import { memo, useLayoutEffect, useRef, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";

import { cn } from "../lib/utils";

interface MarkdownNode {
  readonly type: string;
  value?: string;
  readonly children?: ReadonlyArray<MarkdownNode>;
}

function redactMarkdownText() {
  // Markdown can decode escaped addresses, so redact the rendered text nodes.
  function redact(node: MarkdownNode) {
    if (node.type === "text" && node.value) node.value = notificationDisplayText(node.value);
    node.children?.forEach(redact);
  }

  return redact;
}

const components: Components = {
  a: ({ children }) => <span className="underline decoration-current/40">{children}</span>,
};
const disallowedElements = ["img", "input"];
const remarkPlugins = [remarkGfm, remarkBreaks];
const rehypePlugins = [redactMarkdownText];

export const NotificationPreview = memo(function NotificationPreview({
  text,
  inChat = false,
  expanded = false,
  className,
  contentClassName,
}: {
  readonly text: string;
  readonly inChat?: boolean;
  readonly expanded?: boolean;
  readonly className?: string;
  readonly contentClassName?: string;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [clipped, setClipped] = useState(false);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;

    const measure = () => setClipped(!expanded && viewport.scrollHeight > viewport.clientHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    observer.observe(content);
    return () => observer.disconnect();
  }, [text, inChat, expanded]);

  return (
    <div
      ref={viewportRef}
      data-slot="notification-preview"
      data-clipped={clipped || undefined}
      className={cn(
        "mt-0.5 overflow-hidden text-xs leading-4 text-muted-foreground [overflow-wrap:anywhere] data-[clipped=true]:[mask-image:linear-gradient(to_bottom,black_75%,transparent)]",
        !expanded && (inChat ? "max-h-16" : "max-h-12"),
        className,
      )}
    >
      <div
        ref={contentRef}
        className={cn(
          "space-y-0.5 [&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-2 [&_code]:rounded [&_code]:bg-muted/70 [&_code]:px-1 [&_code]:py-0.25 [&_code]:font-mono [&_code]:text-[0.9em] [&_ol]:list-decimal [&_ol]:pl-5 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-muted/60 [&_pre]:p-2 [&_pre]:whitespace-pre-wrap [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_ul]:list-disc [&_ul]:pl-5 [&_:is(h1,h2,h3,h4,h5,h6,strong)]:font-semibold",
          contentClassName,
        )}
      >
        <ReactMarkdown
          components={components}
          disallowedElements={disallowedElements}
          remarkPlugins={remarkPlugins}
          rehypePlugins={rehypePlugins}
          skipHtml
        >
          {text}
        </ReactMarkdown>
      </div>
    </div>
  );
});
