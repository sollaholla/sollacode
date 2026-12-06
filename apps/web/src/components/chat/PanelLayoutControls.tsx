import { Maximize2Icon, Minimize2Icon, PanelRightIcon, XIcon } from "lucide-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { Toggle } from "../ui/toggle";
import { ToolbarControl } from "../ui/toolbar-control";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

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
            // Outlined like the header actions it ends the row after.
            <ToolbarControl
              size="icon-xs"
              className={cn(
                "shrink-0 [-webkit-app-region:no-drag] max-sm:h-11 max-sm:w-11 max-sm:border-0 max-sm:bg-transparent max-sm:px-0",
                !isSheetClose &&
                  rightPanelOpen &&
                  "sm:border-gold-600 sm:bg-[var(--gold-tint-strong)] sm:dark:border-gold-500",
              )}
              aria-pressed={isSheetClose ? undefined : rightPanelOpen}
              onClick={onToggleRightPanel}
              aria-label={isSheetClose ? "Close workspace panel" : "Toggle right panel"}
              disabled={!rightPanelAvailable}
            >
              <span
                className={cn(
                  "max-sm:inline-flex max-sm:size-8 max-sm:items-center max-sm:justify-center max-sm:rounded-[9px] max-sm:border max-sm:border-[var(--line-strong)] sm:contents",
                  !isSheetClose &&
                    rightPanelOpen &&
                    "max-sm:border-gold-600 max-sm:bg-[var(--gold-tint-strong)] max-sm:dark:border-gold-500",
                )}
              >
                {isSheetClose ? (
                  <XIcon className="size-3.5" />
                ) : (
                  <PanelRightIcon className="size-3.5" />
                )}
              </span>
            </ToolbarControl>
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
          <Toggle
            className="shrink-0 [-webkit-app-region:no-drag]"
            pressed={maximized}
            onPressedChange={onToggle}
            aria-label={label}
            variant="ghost"
            size="sm"
          >
            {maximized ? (
              <Minimize2Icon className="size-4" />
            ) : (
              <Maximize2Icon className="size-4" />
            )}
          </Toggle>
        }
      />
      <TooltipPopup side="bottom">{label}</TooltipPopup>
    </Tooltip>
  );
});
