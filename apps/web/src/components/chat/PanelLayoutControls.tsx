import { Maximize2Icon, Minimize2Icon, PanelRightIcon, XIcon } from "lucide-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/**
 * Shared compact ghost icon-button treatment for right-sidebar chrome controls.
 * Uses an expanded invisible touch hit area on coarse pointers instead of
 * inflating visible button dimensions.
 */
const RIGHT_PANEL_CONTROL_BASE_CLASS =
  "relative inline-flex size-[var(--workspace-titlebar-control-size)] max-sm:size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors [-webkit-app-region:no-drag] hover:bg-accent/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11";

const RIGHT_PANEL_CONTROL_ACTIVE_CLASS =
  "bg-foreground/[0.08] text-foreground hover:bg-foreground/[0.12] dark:bg-white/[0.10] dark:hover:bg-white/[0.14]";

interface PanelLayoutControlsProps {
  rightPanelAvailable: boolean;
  rightPanelOpen: boolean;
  rightPanelShortcutLabel: string | null;
  onToggleRightPanel: () => void;
  /**
   * When rendered inside a full-screen mobile modal sheet, render an explicit
   * close affordance (`XIcon` + `Close workspace panel`) rather than the
   * desktop split-pane toggle.
   */
  mode?: "toggle" | "sheet-close";
}

/**
 * The terminal used to have a toggle here that opened it as a drawer split
 * under the chat. It is now a main surface you switch to from the chat header,
 * so there is nothing to toggle: you are either in the terminal or in the chat.
 */
export const PanelLayoutControls = memo(function PanelLayoutControls({
  rightPanelAvailable,
  rightPanelOpen,
  rightPanelShortcutLabel,
  onToggleRightPanel,
  mode = "toggle",
}: PanelLayoutControlsProps) {
  const isSheetClose = mode === "sheet-close";
  return (
    <div
      className="flex h-full shrink-0 items-center gap-1 [-webkit-app-region:no-drag]"
      data-panel-layout-controls
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              className={cn(
                RIGHT_PANEL_CONTROL_BASE_CLASS,
                !isSheetClose && rightPanelOpen && RIGHT_PANEL_CONTROL_ACTIVE_CLASS,
              )}
              aria-pressed={isSheetClose ? undefined : rightPanelOpen}
              onClick={onToggleRightPanel}
              aria-label={isSheetClose ? "Close workspace panel" : "Toggle right panel"}
              disabled={!rightPanelAvailable}
            >
              {isSheetClose ? (
                <XIcon className="size-3.5" aria-hidden="true" />
              ) : (
                <PanelRightIcon className="size-3.5" aria-hidden="true" />
              )}
            </button>
          }
        />
        <TooltipPopup side="bottom">
          {isSheetClose
            ? "Close workspace panel"
            : rightPanelAvailable
              ? `Toggle right panel${rightPanelShortcutLabel ? ` (${rightPanelShortcutLabel})` : ""}`
              : "Right panel is unavailable"}
        </TooltipPopup>
      </Tooltip>
    </div>
  );
});

export const RightPanelMaximizeControl = memo(function RightPanelMaximizeControl({
  maximized,
  onToggle,
}: {
  maximized: boolean;
  onToggle: () => void;
}) {
  const label = maximized ? "Restore panel size" : "Maximize panel";
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className={cn(
              RIGHT_PANEL_CONTROL_BASE_CLASS,
              maximized && RIGHT_PANEL_CONTROL_ACTIVE_CLASS,
            )}
            aria-pressed={maximized}
            onClick={onToggle}
            aria-label={label}
          >
            {maximized ? (
              <Minimize2Icon className="size-3.5" aria-hidden="true" />
            ) : (
              <Maximize2Icon className="size-3.5" aria-hidden="true" />
            )}
          </button>
        }
      />
      <TooltipPopup side="bottom">{label}</TooltipPopup>
    </Tooltip>
  );
});
