import type { MessagesActivity, MessagesOverview } from "@t3tools/contracts";
import { Fragment, type ReactNode } from "react";
import { cn } from "../../../lib/utils";
import { formatRelativeTimeLabel } from "../../../timestampFormat";
import { Button } from "../../ui/button";
import { RedactedSensitiveText } from "../RedactedSensitiveText";

/**
 * The page's one bold element: what the bridge actually does, drawn as a
 * conversation. Real recent activity when there is some, otherwise a quiet
 * example of what it will look like.
 */
export function ThreadPreview(props: {
  readonly overview: MessagesOverview;
  readonly agentName: (vmAgentId: string) => string;
  readonly connecting: boolean;
  readonly ready: boolean;
  readonly onConnect: (connected: boolean) => void;
}) {
  const { overview } = props;
  const activity = (overview.activity ?? []).slice(0, 4).toReversed();
  const live = overview.bridge.connected && overview.host.listening;
  const state = live
    ? { label: "Listening", tone: "live" as const }
    : overview.bridge.connected
      ? { label: "Connected, not listening yet", tone: "warn" as const }
      : props.ready
        ? { label: "Off", tone: "off" as const }
        : { label: "Not set up", tone: "off" as const };

  return (
    <section
      aria-label="Recent texts"
      className="relative overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--card)]"
    >
      <div className="flex items-center justify-between gap-3 border-b border-[var(--line)] px-4 py-3">
        <span className="flex items-center gap-2 text-[13px] font-medium text-foreground">
          <span
            aria-hidden
            className={cn(
              "size-2 rounded-full",
              state.tone === "live" && "bg-emerald-400",
              state.tone === "warn" && "bg-[var(--gold-500)]",
              state.tone === "off" && "bg-muted-foreground/40",
            )}
          />
          {state.label}
        </span>
        {props.ready && !overview.bridge.connected ? (
          <Button size="sm" disabled={props.connecting} onClick={() => props.onConnect(true)}>
            Turn on
          </Button>
        ) : null}
      </div>
      <ol className="flex flex-col gap-2.5 px-4 py-5" aria-live="polite">
        {activity.length === 0 ? (
          <>
            <Bubble side="in" meta="You" muted>
              Can you move my 3 pm to Friday?
            </Bubble>
            <Bubble side="out" meta="Your agent" muted>
              Done. It's Friday at 3 pm, and I let Alex know.
            </Bubble>
            <li className="pt-1 text-center text-xs text-muted-foreground">
              Once you're set up, the latest texts with your agents show here.
            </li>
          </>
        ) : (
          activity.map((entry) => (
            <ActivityBubble
              // A burst of texts is recorded in the same millisecond; the same
              // words from one chat within a second are passed on only once.
              key={`${entry.at}-${entry.kind}-${entry.who}-${entry.preview}`}
              entry={entry}
              agent={props.agentName(entry.vmAgentId)}
            />
          ))
        )}
      </ol>
    </section>
  );
}

const SENSITIVE_ACTIVITY_TOKEN = /\b(?:[^\s@]+@[^\s@]+\.[^\s@]+|(?:\d{1,3}\.){3}\d{1,3})\b/gu;

function renderActivityWho(who: string, capitalizeYou: boolean): ReactNode {
  if (who === "you") return capitalizeYou ? "You" : "you";
  const parts: Array<ReactNode> = [];
  let cursor = 0;
  for (const match of who.matchAll(SENSITIVE_ACTIVITY_TOKEN)) {
    const start = match.index;
    const token = match[0];
    if (start > cursor) {
      parts.push(<Fragment key={`text:${cursor}`}>{who.slice(cursor, start)}</Fragment>);
    }
    parts.push(
      <RedactedSensitiveText
        key={`sensitive:${start}:${token}`}
        value={token}
        ariaLabel="Reveal contact address"
        revealTooltip="Reveal contact address"
        hideTooltip="Hide contact address"
      />,
    );
    cursor = start + token.length;
  }
  if (parts.length === 0) return who;
  if (cursor < who.length) {
    parts.push(<Fragment key={`text:${cursor}`}>{who.slice(cursor)}</Fragment>);
  }
  return parts;
}

function ActivityBubble(props: { readonly entry: MessagesActivity; readonly agent: string }) {
  const { entry } = props;
  const when = formatRelativeTimeLabel(entry.at);
  if (entry.kind === "held") {
    return (
      <Bubble
        side="in"
        muted
        meta={
          <>
            {renderActivityWho(entry.who, true)} to {props.agent}, held back, {when}
          </>
        }
      >
        {entry.preview}
      </Bubble>
    );
  }
  return entry.kind === "heard" ? (
    <Bubble
      side="in"
      meta={
        <>
          {renderActivityWho(entry.who, true)} to {props.agent}, {when}
        </>
      }
    >
      {entry.preview}
    </Bubble>
  ) : (
    <Bubble
      side="out"
      meta={
        <>
          {props.agent} to {renderActivityWho(entry.who, false)}, {when}
        </>
      }
    >
      {entry.preview}
    </Bubble>
  );
}

function Bubble(props: {
  readonly side: "in" | "out";
  readonly meta: ReactNode;
  readonly muted?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <li
      className={cn(
        "flex max-w-[85%] flex-col gap-1",
        props.side === "out" ? "items-end self-end" : "items-start self-start",
      )}
    >
      <span className="px-1 text-[11px] text-muted-foreground">{props.meta}</span>
      <span
        className={cn(
          "rounded-[18px] px-3.5 py-2 text-[14px] leading-snug break-words",
          props.side === "out"
            ? props.muted
              ? "rounded-br-md border border-dashed border-[var(--gold-line)] bg-[var(--gold-tint)] text-foreground"
              : "rounded-br-md bg-[var(--gold-500)] text-[var(--gold-500-foreground)]"
            : props.muted
              ? "rounded-bl-md border border-dashed border-border/80 bg-muted/50 text-foreground"
              : "rounded-bl-md bg-foreground/[0.08] text-foreground",
        )}
      >
        {props.children}
      </span>
    </li>
  );
}
