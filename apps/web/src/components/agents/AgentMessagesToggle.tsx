import {
  describeAgentMessagesToggle,
  describeTextingNote,
} from "@t3tools/client-runtime/state/agent-messages";
import type { EnvironmentId, VmAgent } from "@t3tools/contracts";
import { LoaderCircleIcon, MessageCircleIcon, MessageCircleOffIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { useAgentMessagesToggle } from "../../state/agentMessagesStore";

/**
 * Header control for toggling the Messages (Mac) system on or off for one agent.
 *
 * - Larger mode (`md:` and up, beside the Call icon): outlined toolbar pill
 *   showing the message bubble icon next to an inline flip toggle switch.
 * - Small icon mode (`max-md:`): square icon button matching the neighboring
 *   Power / Call / Remote / Panel buttons; tapping toggles between on and off.
 */
export function AgentMessagesToggle(props: {
  readonly agent: VmAgent;
  readonly environmentId: EnvironmentId;
  readonly className?: string;
}) {
  const { agent, environmentId, className } = props;
  const { state, busy, toggle } = useAgentMessagesToggle(environmentId, agent);
  if (state === null) return null;

  const { enabled, bridgeConnected, canToggle } = state;
  const copy = describeAgentMessagesToggle({
    agentName: agent.name,
    enabled,
    bridgeConnected,
    canToggle,
  });
  const note = state.kind === "remote" ? describeTextingNote(state.remoteAgent) : null;

  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      aria-label={copy.ariaLabel}
      aria-busy={busy || undefined}
      title={note === null ? copy.title : `${note.title}. ${note.detail} ${copy.title}`}
      disabled={busy || !canToggle}
      data-toolbar-control=""
      data-testid="agent-messages-toggle"
      data-agent-messages={enabled ? "on" : "off"}
      onClick={() => void toggle()}
      className={cn(
        "inline-flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-[10px] border bg-transparent px-2 text-xs text-foreground shadow-none transition-[background-color,border-color,color] duration-150 motion-reduce:transition-none hover:border-foreground/40 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-gold-500/40 disabled:cursor-not-allowed disabled:opacity-60",
        "max-md:h-8 max-md:w-8 max-md:min-w-8 max-md:px-0 pointer-coarse:min-h-8 pointer-coarse:min-w-8",
        enabled
          ? "border-[var(--line-strong)] max-md:border-emerald-700/80 max-md:dark:border-emerald-400/60"
          : "border-[var(--line-strong)]",
        className,
      )}
    >
      {busy ? (
        <LoaderCircleIcon
          className="size-3.5 shrink-0 animate-spin text-muted-foreground"
          aria-hidden
        />
      ) : enabled ? (
        <MessageCircleIcon
          className="size-3.5 shrink-0 text-emerald-700 dark:text-emerald-400"
          aria-hidden
        />
      ) : (
        <>
          <MessageCircleOffIcon
            className="size-3.5 shrink-0 text-muted-foreground md:hidden"
            aria-hidden
          />
          <MessageCircleIcon
            className="hidden size-3.5 shrink-0 text-muted-foreground md:block"
            aria-hidden
          />
        </>
      )}
      <span
        aria-hidden="true"
        data-slot="agent-messages-switch-track"
        className={cn(
          "hidden h-4 w-7 shrink-0 items-center rounded-full p-0.5 transition-colors duration-150 motion-reduce:transition-none md:inline-flex",
          enabled
            ? "bg-emerald-700 dark:bg-emerald-600 dark:ring-1 dark:ring-inset dark:ring-emerald-400/40"
            : "bg-zinc-500 dark:bg-zinc-700 dark:ring-1 dark:ring-inset dark:ring-zinc-500",
        )}
      >
        <span
          data-slot="agent-messages-switch-thumb"
          className={cn(
            "block size-3 rounded-full bg-white shadow-xs transition-transform duration-150 motion-reduce:transition-none",
            enabled ? "translate-x-3" : "translate-x-0",
          )}
        />
      </span>
    </button>
  );
}
