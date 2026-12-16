import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts";
import { interactionModeConfig, interactionModeOptions } from "./interactionModes";
import { runtimeModeConfig, runtimeModeDangerClasses, runtimeModeOptions } from "./runtimeModes";
import { memo, type ReactNode } from "react";
import { EllipsisIcon, LayersIcon, ListTodoIcon, Settings2Icon } from "lucide-react";
import { Button } from "../ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator as MenuDivider,
  MenuTrigger,
} from "../ui/menu";

export const CompactComposerControlsMenu = memo(function CompactComposerControlsMenu(props: {
  activePlan: boolean;
  interactionMode: ProviderInteractionMode;
  planSidebarLabel: string;
  planSidebarOpen: boolean;
  runtimeMode: RuntimeMode;
  showInteractionModeToggle: boolean;
  traitsMenuContent?: ReactNode;
  sharedBackendStatusLabel?: string | undefined;
  onOpenSharedBackendSettings?: (() => void) | undefined;
  onInteractionModeChange: (mode: ProviderInteractionMode) => void;
  onTogglePlanSidebar: () => void;
  onRuntimeModeChange: (mode: RuntimeMode) => void;
}) {
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="sm"
            variant="ghost"
            className="shrink-0 px-2 text-muted-foreground/70 hover:text-foreground/80"
            aria-label="More composer controls"
          />
        }
      >
        <EllipsisIcon aria-hidden="true" className="size-4" />
      </MenuTrigger>
      <MenuPopup align="start">
        {props.sharedBackendStatusLabel ? (
          <>
            <div
              data-compact-composer-shared-backend="true"
              className="flex items-center gap-1.5 px-2 py-1.5 text-xs font-medium text-foreground"
            >
              <LayersIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
              <span className="truncate">{props.sharedBackendStatusLabel}</span>
            </div>
            {props.onOpenSharedBackendSettings ? (
              <MenuItem onClick={props.onOpenSharedBackendSettings}>
                <Settings2Icon className="size-4 shrink-0" aria-hidden="true" />
                Shared Backend settings
              </MenuItem>
            ) : null}
            <MenuDivider />
          </>
        ) : null}
        {props.traitsMenuContent ? (
          <>
            {props.traitsMenuContent}
            <MenuDivider />
          </>
        ) : null}
        {props.showInteractionModeToggle ? (
          <>
            <div className="px-2 py-1.5 font-medium text-muted-foreground text-xs">Mode</div>
            <MenuRadioGroup
              value={props.interactionMode}
              onValueChange={(value) => {
                // Apply the chosen mode. This previously called a toggle, which
                // silently picked the wrong mode as soon as a third existed.
                if (!value || value === props.interactionMode) return;
                props.onInteractionModeChange(value as ProviderInteractionMode);
              }}
            >
              {interactionModeOptions.map((mode) => (
                <MenuRadioItem key={mode} value={mode}>
                  {interactionModeConfig[mode].label}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
            <MenuDivider />
          </>
        ) : null}
        <div className="px-2 py-1.5 font-medium text-muted-foreground text-xs">Access</div>
        <MenuRadioGroup
          value={props.runtimeMode}
          onValueChange={(value) => {
            if (!value || value === props.runtimeMode) return;
            props.onRuntimeModeChange(value as RuntimeMode);
          }}
        >
          {runtimeModeOptions.map((mode) => {
            const option = runtimeModeConfig[mode];
            return (
              <MenuRadioItem
                key={mode}
                value={mode}
                className={
                  option.tone === "danger" ? runtimeModeDangerClasses.compactItem : undefined
                }
              >
                {option.label}
              </MenuRadioItem>
            );
          })}
        </MenuRadioGroup>
        {props.activePlan ? (
          <>
            <MenuDivider />
            <MenuItem onClick={props.onTogglePlanSidebar}>
              <ListTodoIcon className="size-4 shrink-0" />
              {props.planSidebarOpen
                ? `Hide ${props.planSidebarLabel.toLowerCase()} sidebar`
                : `Show ${props.planSidebarLabel.toLowerCase()} sidebar`}
            </MenuItem>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
});
