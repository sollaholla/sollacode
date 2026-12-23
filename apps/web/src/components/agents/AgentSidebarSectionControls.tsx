import type { EnvironmentId, VmAgent } from "@t3tools/contracts";
import {
  CircleCheckIcon,
  CircleDashedIcon,
  HourglassIcon,
  MessageSquareDotIcon,
  PauseIcon,
  PlusIcon,
  ShieldAlertIcon,
} from "lucide-react";

import { WAITING_FOR_SLOT_LABEL } from "@t3tools/client-runtime/state/slot-wait";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { AgentGlyph } from "./AgentGlyph";
import { AgentIntroDialog } from "./AgentIntroDialog";
import { CreateAgentDialog } from "./CreateAgentDialog";
import { DeleteAgentDialog } from "./DeleteAgentDialog";
import { RenameAgentDialog } from "./RenameAgentDialog";

/**
 * The Threads header's + button, exactly, so the icons down the sidebar's right
 * edge line up and sit the same distance apart. On a touch screen the tap area
 * grows past the 28px button without moving the icon.
 */
export const SECTION_ICON_BUTTON_CLASS_NAME =
  "relative inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-8 pointer-coarse:after:min-w-8 hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** The empty Agents section: three of the cast and a way into the intro. */
export function MeetAgentsButton(props: { readonly onClick: () => void }) {
  return (
    <button
      type="button"
      data-testid="agents-meet"
      onClick={props.onClick}
      className="flex min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="isolate flex shrink-0 -space-x-2" aria-hidden>
        {[0, 4, 3].map((avatarColor, index) => (
          // A fixed stacking order: an animating character (a transform)
          // otherwise paints over its neighbours, so they swapped places.
          <span key={avatarColor} className="relative inline-flex" style={{ zIndex: index + 1 }}>
            <AgentGlyph
              agentId={`agent-intro-${avatarColor}`}
              avatarColor={avatarColor}
              online
              className="size-6"
            />
          </span>
        ))}
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-xs font-medium">Meet your agents</span>
        <span className="truncate text-[11px] text-sidebar-muted-foreground">
          Create your first one
        </span>
      </span>
    </button>
  );
}

export function NewAgentButton(props: { readonly onClick: () => void }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label="New agent"
            data-testid="agents-add"
            className={SECTION_ICON_BUTTON_CLASS_NAME}
            onClick={props.onClick}
          />
        }
      >
        <PlusIcon className="size-3.5" />
      </TooltipTrigger>
      <TooltipPopup side="right">New agent</TooltipPopup>
    </Tooltip>
  );
}

/**
 * Compact status glyph for an agent sidebar row. Every branch wraps its icon in
 * a `<span>` so `SidebarMenuButton`'s direct-child `<svg>` rule does not strip
 * its status tint.
 */
export function AgentRowStatusIndicator(props: {
  readonly needsApproval: boolean;
  readonly needsInput: boolean;
  readonly status: string | null;
  readonly working: boolean;
  readonly done: boolean;
}) {
  if (props.needsApproval) {
    // Amber approval / indigo input, the hues sidebar v1, the thread rows
    // and the mobile Live Activity all use for these two states.
    return (
      <span
        title="Waiting for your approval"
        className="flex shrink-0 items-center text-amber-700 dark:text-amber-300"
      >
        <ShieldAlertIcon className="size-4 shrink-0" aria-label="Waiting for your approval" />
      </span>
    );
  }
  if (props.needsInput) {
    return (
      <span
        title="Waiting for your input"
        className="flex shrink-0 items-center text-blue-600 dark:text-blue-300"
      >
        <MessageSquareDotIcon className="size-4 shrink-0" aria-label="Waiting for your input" />
      </span>
    );
  }
  if (props.status === "paused") {
    return (
      <span
        title="Paused for provider usage"
        className="flex shrink-0 items-center text-amber-700 dark:text-amber-300"
      >
        <PauseIcon className="size-4 shrink-0" role="img" aria-label="Paused for provider usage" />
      </span>
    );
  }
  if (props.status === "waiting-for-slot") {
    return (
      <span
        title={WAITING_FOR_SLOT_LABEL}
        className="flex shrink-0 items-center text-sidebar-foreground/80"
      >
        <HourglassIcon
          className="size-3.5 shrink-0"
          role="img"
          aria-label={WAITING_FOR_SLOT_LABEL}
        />
      </span>
    );
  }
  if (props.working) {
    return (
      <span
        title="Working"
        className="flex shrink-0 items-center animate-sidebar-working-text text-gold-700 motion-reduce:animate-none dark:text-gold-400"
      >
        <CircleDashedIcon className="size-4 shrink-0" aria-label="Working" />
      </span>
    );
  }
  if (props.done) {
    // Same slot, same emerald as the thread rows' "Done", label dropped
    // for width exactly like the working icon above it.
    return (
      <span
        title="Done"
        className="flex shrink-0 items-center text-emerald-700 dark:text-emerald-300"
      >
        <CircleCheckIcon className="size-4 shrink-0" aria-label="Done" />
      </span>
    );
  }
  return null;
}

export function AgentEnvironmentDialogs(props: {
  readonly environmentId: EnvironmentId;
  readonly createOpen: boolean;
  readonly createWithIntro: boolean;
  readonly onCreateOpenChange: (open: boolean) => void;
  readonly onOpenBuilder: () => void;
  readonly pendingRename: VmAgent | null;
  readonly onCloseRename: () => void;
  readonly pendingDelete: VmAgent | null;
  readonly onCloseDelete: () => void;
}) {
  return (
    <>
      {props.createWithIntro ? (
        <AgentIntroDialog
          open={props.createOpen}
          onOpenChange={props.onCreateOpenChange}
          environmentId={props.environmentId}
          onBuildWithAi={props.onOpenBuilder}
        />
      ) : (
        <CreateAgentDialog
          open={props.createOpen}
          onOpenChange={props.onCreateOpenChange}
          environmentId={props.environmentId}
        />
      )}

      {props.pendingRename ? (
        <RenameAgentDialog
          environmentId={props.environmentId}
          agent={props.pendingRename}
          onClose={props.onCloseRename}
        />
      ) : null}
      {props.pendingDelete ? (
        <DeleteAgentDialog
          open
          onOpenChange={(next) => {
            if (!next) props.onCloseDelete();
          }}
          environmentId={props.environmentId}
          agentId={props.pendingDelete.vmAgentId}
          agentName={props.pendingDelete.name}
        />
      ) : null}
    </>
  );
}
