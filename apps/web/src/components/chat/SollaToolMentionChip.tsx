import type { SollaToolMentionEntry } from "@t3tools/contracts";
import { findSollaToolMentions, resolveSollaToolMention } from "@t3tools/shared/sollaToolMentions";
import { WrenchIcon } from "lucide-react";
import { Fragment, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import {
  CHAT_INLINE_CHIP_CLASS_NAME,
  COMPOSER_INLINE_CHIP_ICON_CLASS_NAME,
} from "../composerInlineChip";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export function SollaToolMentionChip(props: {
  source: string;
  tools: ReadonlyArray<SollaToolMentionEntry>;
  inComposer?: boolean;
}) {
  const mention = findSollaToolMentions(props.source).next().value;
  if (!mention || mention.source !== props.source) return <>{props.source}</>;
  const tools = resolveSollaToolMention(props.tools, mention.category, mention.name);
  if (tools.length === 0) return <>{props.source}</>;
  const name = mention.name ? tools[0]?.name : mention.category;
  const description = mention.name
    ? tools[0]?.summary
    : `${tools.length} Solla tools. Type @${mention.category}/ to browse them.`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            contentEditable={props.inComposer ? false : undefined}
            data-composer-mention-chip={props.inComposer ? "true" : undefined}
            data-markdown-copy={props.inComposer ? undefined : props.source}
            data-solla-tool-mention={name}
            tabIndex={0}
            className={cn(
              CHAT_INLINE_CHIP_CLASS_NAME,
              "max-w-full border-sky-500/30 bg-sky-500/12 font-mono text-sky-800 dark:text-sky-200",
              props.inComposer && "select-none",
            )}
          />
        }
      >
        <WrenchIcon aria-hidden className={COMPOSER_INLINE_CHIP_ICON_CLASS_NAME} />
        <span className="truncate">{props.source}</span>
      </TooltipTrigger>
      <TooltipPopup align="start" className="max-w-80 whitespace-normal text-pretty">
        <div className="space-y-0.5 px-1 py-1">
          <div className="font-mono font-semibold wrap-anywhere">{name}</div>
          {description ? (
            <div className="leading-relaxed text-muted-foreground">{description}</div>
          ) : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

export function SollaToolInlineText(props: {
  text: string;
  tools: ReadonlyArray<SollaToolMentionEntry>;
  renderText: (text: string) => ReactNode;
}) {
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const mention of findSollaToolMentions(props.text)) {
    if (mention.start > cursor) {
      nodes.push(
        <Fragment key={cursor}>
          {props.renderText(props.text.slice(cursor, mention.start))}
        </Fragment>,
      );
    }
    nodes.push(
      <SollaToolMentionChip key={mention.start} source={mention.source} tools={props.tools} />,
    );
    cursor = mention.end;
  }
  if (cursor === 0) return <>{props.renderText(props.text)}</>;
  if (cursor < props.text.length) {
    nodes.push(<Fragment key={cursor}>{props.renderText(props.text.slice(cursor))}</Fragment>);
  }
  return <>{nodes}</>;
}
