import type { SollaToolMentionEntry } from "@t3tools/contracts";
import {
  findSollaFeatureMentions,
  getSollaFeatureMention,
} from "@t3tools/shared/sollaFeatureMentions";
import { findSollaToolMentions, resolveSollaToolMention } from "@t3tools/shared/sollaToolMentions";
import { SparklesIcon, WrenchIcon } from "lucide-react";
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
  const feature = getSollaFeatureMention(props.source);
  let name: string;
  let description: string | undefined;
  if (feature) {
    name = feature.title;
    description = feature.description;
  } else {
    const mention = findSollaToolMentions(props.source).next().value;
    if (!mention || mention.source !== props.source) return <>{props.source}</>;
    const tools = resolveSollaToolMention(props.tools, mention.category, mention.name);
    const tool = tools[0];
    if (!tool) return <>{props.source}</>;
    name = mention.name ? tool.name : mention.category;
    description = mention.name
      ? tool.summary
      : `${tools.length} Solla tools. Type @${mention.category}/ to browse them.`;
  }
  const Icon = feature ? SparklesIcon : WrenchIcon;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            contentEditable={props.inComposer ? false : undefined}
            data-composer-mention-chip={props.inComposer ? "true" : undefined}
            data-markdown-copy={props.inComposer ? undefined : props.source}
            data-solla-feature-mention={feature?.name}
            data-solla-tool-mention={feature ? undefined : name}
            tabIndex={0}
            className={cn(
              CHAT_INLINE_CHIP_CLASS_NAME,
              "max-w-full border-sky-500/30 bg-sky-500/12 font-mono text-sky-800 dark:text-sky-200",
              props.inComposer && "select-none",
            )}
          />
        }
      >
        <Icon aria-hidden className={COMPOSER_INLINE_CHIP_ICON_CLASS_NAME} />
        <span className="min-w-0 truncate">{props.source}</span>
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
  const mentions = [
    ...findSollaFeatureMentions(props.text),
    ...findSollaToolMentions(props.text),
  ].sort((a, b) => a.start - b.start);
  if (mentions.length === 0) return <>{props.renderText(props.text)}</>;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const mention of mentions) {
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
  if (cursor < props.text.length) {
    nodes.push(<Fragment key={cursor}>{props.renderText(props.text.slice(cursor))}</Fragment>);
  }
  return <>{nodes}</>;
}
