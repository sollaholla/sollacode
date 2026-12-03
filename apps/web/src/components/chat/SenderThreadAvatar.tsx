/**
 * The profile-style avatar beside a message another chat sent.
 *
 * A monogram — the first letter of the sending chat's title — on a tint picked
 * from the sender's thread id, so the same chat keeps the same color across
 * renames and across every thread it writes to. The full title lives in the
 * tooltip and the accessible name; clicking opens the sending chat. A sender on
 * another computer this device does not reach still shows its avatar, but has
 * nowhere to go.
 *
 * A chat that is an agent's own (its texts from Messages arrive that way, and
 * so do its asks to other chats) shows that agent's orb instead.
 */
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import {
  resolveSenderThreadRef,
  senderAvatarHue,
  senderAvatarMonogram,
} from "@t3tools/client-runtime/state/thread-provenance";
import { Link } from "@tanstack/react-router";
import { MessageCircleIcon } from "lucide-react";
import type { CSSProperties } from "react";

import { useEnvironmentAgents } from "../../agentCall/agentCallData";
import { useEnvironment } from "../../state/environments";
import { AgentGlyph } from "../agents/AgentGlyph";
import { cn } from "~/lib/utils";
import { collapseSenderSideChats } from "../../lib/senderThreadNavigation";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/**
 * Sets `--sender-hue` for the avatar and the bubble beside it, so both read as
 * the same sender.
 */
export function senderHueStyle(senderThreadId: string): CSSProperties {
  return { "--sender-hue": senderAvatarHue(senderThreadId) } as CSSProperties;
}

/**
 * Whether a message is a text the Messages bridge delivered: the server sends
 * those into the agent's own chat, from that same chat, titled
 * "<who> · Messages".
 */
export function isMessagesBridgeText(input: {
  readonly senderThreadId: string;
  readonly senderThreadTitle: string | undefined;
  readonly threadId: string | null;
}): boolean {
  const title = input.senderThreadTitle ?? "";
  return (
    input.threadId !== null &&
    input.senderThreadId === input.threadId &&
    (title === "Messages" || title.endsWith(" · Messages"))
  );
}

/** Bubble classes tinted to match the sender's avatar. */
export const SENDER_BUBBLE_CLASS_NAME =
  "relative min-w-0 rounded-[14px] rounded-tl-[5px] border border-[oklch(0.62_0.07_var(--sender-hue)/0.24)] bg-[oklch(0.62_0.07_var(--sender-hue)/0.07)] px-3.5 py-3";

const AVATAR_CLASS_NAME = cn(
  "relative inline-flex size-8 shrink-0 select-none items-center justify-center overflow-hidden rounded-full",
  "font-semibold text-[13px] leading-none tracking-[-0.01em]",
  // A vertical grade in the sender's hue, lit from above like a contact card
  // monogram: pale in light mode, rich in dark mode.
  "bg-linear-to-b from-[oklch(0.94_0.045_var(--sender-hue))] to-[oklch(0.86_0.075_var(--sender-hue))] text-[oklch(0.38_0.11_var(--sender-hue))]",
  "dark:from-[oklch(0.58_0.12_var(--sender-hue))] dark:to-[oklch(0.42_0.1_var(--sender-hue))] dark:text-[oklch(0.98_0.015_var(--sender-hue))]",
  // A hairline ring in the same hue, a top highlight and a drop shadow, so
  // the disc keeps an edge on any bubble or page color. The drop shadow falls
  // straight down (negative spread): the avatar sits flush against the
  // timeline's clipped left edge, so anything spilling sideways gets cut off.
  "shadow-[inset_0_0_0_1px_oklch(0.5_0.1_var(--sender-hue)/0.22),inset_0_1px_0_rgb(255_255_255/0.35),0_2px_2px_-1px_rgb(0_0_0/0.18)]",
  "dark:shadow-[inset_0_0_0_1px_oklch(0.75_0.1_var(--sender-hue)/0.22),inset_0_1px_0_rgb(255_255_255/0.18),0_2px_3px_-1px_rgb(0_0_0/0.5)]",
  "dark:[text-shadow:0_1px_1px_rgb(0_0_0/0.25)]",
);

/**
 * A green disc with a white speech bubble, in the spirit of the Messages app
 * icon, for texts that reached an agent through Messages.
 */
function MessagesBubbleGlyph() {
  return (
    <svg viewBox="0 0 32 32" className="size-8" aria-hidden>
      <defs>
        <linearGradient id="sender-messages-bg" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#8BEA7F" />
          <stop offset="1" stopColor="#4CCB5A" />
        </linearGradient>
        <linearGradient id="sender-messages-bubble" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#FFFFFF" />
          <stop offset="1" stopColor="#E3F7DF" />
        </linearGradient>
      </defs>
      <circle cx="16" cy="16" r="16" fill="url(#sender-messages-bg)" />
      <path
        d="M16 7.5c-5.25 0-9.5 3.4-9.5 7.6 0 2.5 1.5 4.7 3.8 6.1-.2 1.3-.9 2.5-1.9 3.4 2-.1 3.7-.8 5-1.9.85.2 1.7.3 2.6.3 5.25 0 9.5-3.4 9.5-7.9S21.25 7.5 16 7.5Z"
        fill="url(#sender-messages-bubble)"
      />
    </svg>
  );
}

/** The orb draws its own disc and glass; only the shape and focus ring stay. */
const AGENT_AVATAR_CLASS_NAME =
  "relative inline-flex size-8 shrink-0 select-none items-center justify-center rounded-full hover:opacity-90";

type SenderAgent = NonNullable<ReturnType<typeof useEnvironmentAgents>>[number];

function senderAvatarFace(
  title: string | undefined,
  agent: SenderAgent | null,
  viaMessages?: boolean,
) {
  const monogram = senderAvatarMonogram(title);
  return viaMessages ? (
    <MessagesBubbleGlyph />
  ) : agent ? (
    <AgentGlyph
      agentId={agent.vmAgentId}
      avatarColor={agent.avatarColor}
      online={agent.status === "running"}
      className="size-full"
    />
  ) : monogram ? (
    <span className="relative" aria-hidden>
      {monogram}
    </span>
  ) : (
    <MessageCircleIcon className="relative size-3.5" aria-hidden />
  );
}

/** Decorative avatar for controls that supply their own link and accessible name. */
export function SenderThreadAvatarIcon(props: {
  readonly threadRef: ScopedThreadRef;
  readonly title: string | undefined;
  readonly className?: string;
}) {
  const { environmentId, threadId } = props.threadRef;
  const agents = useEnvironmentAgents(environmentId);
  const agent = agents?.find((candidate) => candidate.threadId === threadId) ?? null;
  return (
    <span
      aria-hidden
      className={cn(agent ? AGENT_AVATAR_CLASS_NAME : AVATAR_CLASS_NAME, props.className)}
      style={senderHueStyle(threadId)}
    >
      {senderAvatarFace(props.title, agent)}
    </span>
  );
}

export function SenderThreadAvatar(props: {
  readonly routeRef: ScopedThreadRef | null;
  readonly environmentId: EnvironmentId;
  readonly senderThreadId: ThreadId;
  readonly title: string | undefined;
  /** A text that reached this agent through Messages: shows the Messages bubble. */
  readonly viaMessages?: boolean;
  readonly className?: string;
}) {
  const target = resolveSenderThreadRef(props.environmentId, props.senderThreadId);
  const reachable = useEnvironment(target.environmentId) !== null;
  const name = props.title?.trim() || "Another chat";
  const agents = useEnvironmentAgents(target.environmentId);
  // A sender on another computer arrives as a remote id; its own chat id is
  // what that computer's agent registry holds.
  const agent = props.viaMessages
    ? null
    : (agents?.find((candidate) => candidate.threadId === target.threadId) ?? null);
  const face = senderAvatarFace(props.title, agent, props.viaMessages);
  const avatarClassName = agent || props.viaMessages ? AGENT_AVATAR_CLASS_NAME : AVATAR_CLASS_NAME;
  const trigger = reachable ? (
    <Link
      to="/$environmentId/$threadId"
      params={target}
      aria-label={`From ${name}. Open chat`}
      onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
          return;
        collapseSenderSideChats(props.routeRef, target);
      }}
      className={cn(
        avatarClassName,
        // Hover stays inside the disc: no scale or outer glow, because the
        // timeline clips at the avatar's left edge and would slice it flat.
        agent
          ? "transition-opacity duration-150 ease-out"
          : "transition-[box-shadow,--tw-gradient-from,--tw-gradient-to] duration-150 ease-out",
        !agent &&
          "hover:shadow-[inset_0_0_0_1.5px_oklch(0.5_0.12_var(--sender-hue)/0.55),inset_0_1px_0_rgb(255_255_255/0.45),0_2px_2px_-1px_rgb(0_0_0/0.18)]",
        !agent &&
          "dark:hover:shadow-[inset_0_0_0_1.5px_oklch(0.85_0.1_var(--sender-hue)/0.6),inset_0_1px_0_rgb(255_255_255/0.25),0_2px_3px_-1px_rgb(0_0_0/0.5)]",
        !agent &&
          "hover:from-[oklch(0.96_0.05_var(--sender-hue))] dark:hover:from-[oklch(0.64_0.13_var(--sender-hue))] dark:hover:to-[oklch(0.47_0.11_var(--sender-hue))]",
        "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
        props.className,
      )}
    />
  ) : (
    <span role="img" aria-label={`From ${name}`} className={cn(avatarClassName, props.className)} />
  );

  return (
    <Tooltip>
      <TooltipTrigger render={trigger}>{face}</TooltipTrigger>
      <TooltipPopup side="top" align="start">
        <span className="flex max-w-72 flex-col gap-0.5 py-0.5">
          <span className="truncate font-medium text-foreground">{name}</span>
          <span className="text-muted-foreground">
            {reachable
              ? "Sent this message · click to open"
              : "Sent this message from another computer"}
          </span>
        </span>
      </TooltipPopup>
    </Tooltip>
  );
}
