import { cn } from "../../lib/utils";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";
import { Kbd, KbdGroup } from "../ui/kbd";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { AddProjectCloneFlow } from "./addProjectRemote";
import type { RemoteProjectContextDisplay } from "./useCommandPaletteAddProject";

export interface CommandPaletteInputAccessoryProps {
  readonly addProjectCloneFlow: AddProjectCloneFlow | null;
  readonly isBrowsing: boolean;
  readonly remoteProjectButtonLabel: string | null;
  readonly canSubmitRemoteProjectFlow: boolean;
  readonly isRemoteProjectPending: boolean;
  readonly hasHighlightedBrowseItem: boolean;
  readonly submitActionLabel: string;
  readonly addShortcutLabel: string;
  readonly submitModifierLabel: string;
  readonly canBrowseEnvironmentCreateProject: boolean;
  readonly relativePathNeedsActiveProject: boolean;
  readonly isCloneDestinationStep: boolean;
  readonly onSubmitRepository: () => void;
  readonly onSubmitBrowse: () => void;
}

export function CommandPaletteInputAccessory({
  addProjectCloneFlow,
  isBrowsing,
  remoteProjectButtonLabel,
  canSubmitRemoteProjectFlow,
  isRemoteProjectPending,
  hasHighlightedBrowseItem,
  submitActionLabel,
  addShortcutLabel,
  submitModifierLabel,
  canBrowseEnvironmentCreateProject,
  relativePathNeedsActiveProject,
  isCloneDestinationStep,
  onSubmitRepository,
  onSubmitBrowse,
}: CommandPaletteInputAccessoryProps) {
  if (addProjectCloneFlow?.step === "repository") {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="outline"
              size="xs"
              tabIndex={-1}
              className="absolute inset-e-2.5 top-1/2 gap-1.5 pe-1 ps-2 -translate-y-1/2"
              aria-label={`${remoteProjectButtonLabel ?? "Continue"} (Enter)`}
              disabled={!canSubmitRemoteProjectFlow}
              onMouseDown={(event) => {
                event.preventDefault();
              }}
              onClick={onSubmitRepository}
            />
          }
        >
          <span>{isRemoteProjectPending ? "Working" : remoteProjectButtonLabel}</span>
          <KbdGroup className="pointer-events-none -me-0.5 items-center gap-1">
            <Kbd>Enter</Kbd>
          </KbdGroup>
        </TooltipTrigger>
        <TooltipPopup side="top">{remoteProjectButtonLabel ?? "Continue"} (Enter)</TooltipPopup>
      </Tooltip>
    );
  }

  if (isBrowsing) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="outline"
              size="xs"
              tabIndex={-1}
              className={cn(
                "absolute inset-e-2.5 top-1/2 pe-1 ps-2 -translate-y-1/2",
                hasHighlightedBrowseItem ? "gap-1" : "gap-1.5",
              )}
              aria-label={`${submitActionLabel} (${addShortcutLabel})`}
              disabled={
                !canBrowseEnvironmentCreateProject ||
                relativePathNeedsActiveProject ||
                (isCloneDestinationStep && isRemoteProjectPending)
              }
              onMouseDown={(event) => {
                event.preventDefault();
              }}
              onClick={onSubmitBrowse}
            />
          }
        >
          <span>
            {isCloneDestinationStep && isRemoteProjectPending ? "Cloning" : submitActionLabel}
          </span>
          <KbdGroup className="pointer-events-none -me-0.5 items-center gap-1">
            <Kbd>{hasHighlightedBrowseItem ? `${submitModifierLabel} Enter` : "Enter"}</Kbd>
          </KbdGroup>
        </TooltipTrigger>
        <TooltipPopup side="top">
          {submitActionLabel} ({addShortcutLabel})
        </TooltipPopup>
      </Tooltip>
    );
  }

  return null;
}

export function CommandPaletteRemoteProjectHeader({
  remoteProjectContext,
}: {
  readonly remoteProjectContext: RemoteProjectContextDisplay;
}) {
  return (
    <div className="p-2 pb-0">
      <div className="px-2 py-1.5 font-medium text-muted-foreground text-xs">Repository</div>
      <div className="flex min-h-8 items-center gap-2 rounded-sm px-2 py-1.5">
        {remoteProjectContext.icon}
        <span className="flex min-w-0 flex-1 flex-col items-start">
          {remoteProjectContext.redactTitle ? (
            <RedactedSensitiveText
              value={remoteProjectContext.title}
              ariaLabel="Remote repository"
              revealTooltip="Click to reveal repository"
              hideTooltip="Click to hide repository"
              confirmationMessage="Reveal this remote repository? Make sure nobody else can see your screen."
              confirmationMode="inline"
              className="max-w-full truncate text-foreground text-sm"
            />
          ) : (
            <span className="truncate text-foreground text-sm">{remoteProjectContext.title}</span>
          )}
          {remoteProjectContext.redactDescription ? (
            <RedactedSensitiveText
              value={remoteProjectContext.description}
              ariaLabel="Remote repository URL"
              revealTooltip="Click to reveal remote repository URL"
              hideTooltip="Click to hide remote repository URL"
              confirmationMessage="Reveal this remote repository URL? Make sure nobody else can see your screen."
              confirmationMode="inline"
              className="max-w-full truncate text-muted-foreground text-xs"
            />
          ) : (
            <span className="truncate text-muted-foreground text-xs">
              {remoteProjectContext.description}
            </span>
          )}
        </span>
      </div>
    </div>
  );
}
