import {
  Code2,
  Columns2,
  FileDiff,
  Files,
  Globe2,
  MessagesSquare,
  Package,
  Plus,
  Smartphone,
  TerminalSquare,
} from "lucide-react";
import type { ReactElement, ReactNode } from "react";

import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import type { RightPanelSurface } from "~/rightPanelStore";

import { rightPanelNewSurfaceKinds, SURFACE_DISABLED_REASONS } from "./helpers";

function DisabledReasonTooltip(props: { reason: string; trigger: ReactElement }) {
  return (
    <Tooltip>
      <TooltipTrigger render={props.trigger} />
      <TooltipPopup side="top">{props.reason}</TooltipPopup>
    </Tooltip>
  );
}

function SurfaceMenuItem(props: {
  available: boolean;
  disabledReason?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  const item = (
    <MenuItem
      className={!props.available ? "data-disabled:pointer-events-auto" : undefined}
      onClick={props.onClick}
      disabled={!props.available}
    >
      {props.children}
    </MenuItem>
  );
  if (props.available || !props.disabledReason) return item;
  return <DisabledReasonTooltip reason={props.disabledReason} trigger={item} />;
}

const SURFACE_CARD_CLASS_NAME =
  "flex min-h-28 w-full flex-col items-start rounded-lg border border-border bg-card p-4 text-left transition hover:border-border hover:bg-accent/60 dark:border-transparent dark:shadow-none dark:inset-ring-1 dark:inset-ring-white/5";

export function RightPanelEmptyState(props: {
  onAddBrowser: () => void;
  onAddSimulator?: (() => void) | undefined;
  onAddTerminal: () => void;
  onAddCode?: (() => void) | undefined;
  onAddDiff: () => void;
  onAddFiles: () => void;
  onAddSideChat: () => void;
  browserAvailable: boolean;
  simulatorAvailable?: boolean | undefined;
  codeAvailable?: boolean | undefined;
  diffAvailable: boolean;
  filesAvailable: boolean;
  sideChatAvailable: boolean;
  /** Artifact choices behind the Artifacts card, the same ones the new-surface menu offers. */
  artifactMenu?: ReactNode;
}) {
  const codeAvailable = props.codeAvailable ?? props.filesAvailable;
  const simulatorAvailable = props.simulatorAvailable ?? props.browserAvailable;
  const actions = [
    {
      label: "Browser",
      description: "Open a local app or URL.",
      icon: Globe2,
      available: props.browserAvailable,
      disabledReason: SURFACE_DISABLED_REASONS.browser,
      onClick: props.onAddBrowser,
    },
    {
      label: "Simulator",
      description: "Run and interact with iOS or Android simulators.",
      icon: Smartphone,
      available: simulatorAvailable && props.onAddSimulator !== undefined,
      disabledReason: SURFACE_DISABLED_REASONS.simulator,
      onClick: props.onAddSimulator ?? (() => undefined),
    },
    {
      label: "Terminal",
      description: "Start a shell in this workspace.",
      icon: TerminalSquare,
      available: true,
      disabledReason: null,
      onClick: props.onAddTerminal,
    },
    {
      label: "Code",
      description: "IDE with explorer, autocomplete, git blame, and debugging.",
      icon: Code2,
      available: codeAvailable && props.onAddCode !== undefined,
      disabledReason: SURFACE_DISABLED_REASONS.code,
      onClick: props.onAddCode ?? (() => undefined),
    },
    {
      label: "Files",
      description: "Browse and read workspace files.",
      icon: Files,
      available: props.filesAvailable,
      disabledReason: SURFACE_DISABLED_REASONS.files,
      onClick: props.onAddFiles,
    },
    {
      label: "Diff",
      description: "Review changes in this thread.",
      icon: FileDiff,
      available: props.diffAvailable,
      disabledReason: SURFACE_DISABLED_REASONS.diff,
      onClick: props.onAddDiff,
    },
    {
      label: "Side Chat",
      description: "Fork an isolated, disposable sub-agent.",
      icon: MessagesSquare,
      available: props.sideChatAvailable,
      disabledReason: SURFACE_DISABLED_REASONS.sideChat,
      onClick: props.onAddSideChat,
    },
  ] as const;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-6">
        <div className="w-full max-w-xl">
          <div className="mb-5 text-center">
            <h2 className="text-sm font-medium text-foreground">Open a surface</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              Choose what to show in the right panel.
            </p>
          </div>
          <div className="grid grid-cols-1 gap-2 min-[360px]:grid-cols-2">
            {actions.map((action) => {
              const Icon = action.icon;
              const content = (
                <>
                  <Icon className="mb-3 size-5" aria-hidden="true" />
                  <span className="text-sm font-medium">{action.label}</span>
                  <span className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    {action.description}
                  </span>
                </>
              );
              if (action.available) {
                return (
                  <button
                    key={action.label}
                    type="button"
                    onClick={action.onClick}
                    className={SURFACE_CARD_CLASS_NAME}
                  >
                    {content}
                  </button>
                );
              }
              const disabledCard = (
                <button
                  type="button"
                  className="flex min-h-28 w-full cursor-not-allowed flex-col items-start rounded-lg border border-border bg-card p-4 text-left opacity-40 dark:border-transparent dark:shadow-none dark:inset-ring-1 dark:inset-ring-white/5"
                  aria-disabled="true"
                >
                  {content}
                </button>
              );
              return (
                <DisabledReasonTooltip
                  key={action.label}
                  reason={action.disabledReason}
                  trigger={disabledCard}
                />
              );
            })}
            {props.artifactMenu != null ? (
              <Menu>
                <MenuTrigger className={SURFACE_CARD_CLASS_NAME}>
                  <Package className="mb-3 size-5" />
                  <span className="text-sm font-medium">Artifacts</span>
                  <span className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    Open or request an artifact for this thread.
                  </span>
                </MenuTrigger>
                <MenuPopup align="start" side="bottom" sideOffset={6} className="min-w-64">
                  {props.artifactMenu}
                </MenuPopup>
              </Menu>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

export function AddSurfaceMenu(props: {
  onAddBrowser: () => void;
  onAddSimulator?: (() => void) | undefined;
  onAddTerminal: () => void;
  onAddCode?: (() => void) | undefined;
  onAddDiff: () => void;
  onAddFiles: () => void;
  onAddSideChat: () => void;
  browserAvailable: boolean;
  simulatorAvailable?: boolean | undefined;
  codeAvailable?: boolean | undefined;
  diffAvailable: boolean;
  filesAvailable: boolean;
  sideChatAvailable: boolean;
  artifactMenu?: ReactNode;
}) {
  return (
    <Menu>
      <MenuTrigger
        className="relative inline-flex size-7 max-md:size-11 pointer-coarse:size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground [-webkit-app-region:no-drag] hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label="Add panel surface"
      >
        <Plus className="size-4" aria-hidden />
      </MenuTrigger>
      <MenuPopup align="end" side="bottom" sideOffset={6} className="min-w-44">
        {rightPanelNewSurfaceKinds(props.artifactMenu != null).map((kind) => {
          switch (kind) {
            case "browser":
              return (
                <SurfaceMenuItem
                  key={kind}
                  available={props.browserAvailable}
                  disabledReason={SURFACE_DISABLED_REASONS.browser}
                  onClick={props.onAddBrowser}
                >
                  <Globe2 />
                  Browser
                </SurfaceMenuItem>
              );
            case "simulator":
              return (
                <SurfaceMenuItem
                  key={kind}
                  available={
                    (props.simulatorAvailable ?? props.browserAvailable) &&
                    props.onAddSimulator !== undefined
                  }
                  disabledReason={SURFACE_DISABLED_REASONS.simulator}
                  onClick={() => props.onAddSimulator?.()}
                >
                  <Smartphone />
                  Simulator
                </SurfaceMenuItem>
              );
            case "terminal":
              return (
                <SurfaceMenuItem key={kind} available onClick={props.onAddTerminal}>
                  <TerminalSquare />
                  Terminal
                </SurfaceMenuItem>
              );
            case "code":
              return (
                <SurfaceMenuItem
                  key={kind}
                  available={
                    (props.codeAvailable ?? props.filesAvailable) && props.onAddCode !== undefined
                  }
                  disabledReason={SURFACE_DISABLED_REASONS.code}
                  onClick={() => props.onAddCode?.()}
                >
                  <Code2 />
                  Code
                </SurfaceMenuItem>
              );
            case "files":
              return (
                <SurfaceMenuItem
                  key={kind}
                  available={props.filesAvailable}
                  disabledReason={SURFACE_DISABLED_REASONS.files}
                  onClick={props.onAddFiles}
                >
                  <Files />
                  Files
                </SurfaceMenuItem>
              );
            case "artifact":
              return (
                <MenuSub key={kind}>
                  <MenuSubTrigger>
                    <Package />
                    Artifacts
                  </MenuSubTrigger>
                  <MenuSubPopup className="min-w-64">{props.artifactMenu}</MenuSubPopup>
                </MenuSub>
              );
            case "diff":
              return (
                <SurfaceMenuItem
                  key={kind}
                  available={props.diffAvailable}
                  disabledReason={SURFACE_DISABLED_REASONS.diff}
                  onClick={props.onAddDiff}
                >
                  <FileDiff />
                  Diff
                </SurfaceMenuItem>
              );
            case "side-chat":
              return (
                <SurfaceMenuItem
                  key={kind}
                  available={props.sideChatAvailable}
                  disabledReason={SURFACE_DISABLED_REASONS.sideChat}
                  onClick={props.onAddSideChat}
                >
                  <MessagesSquare />
                  Side Chat
                </SurfaceMenuItem>
              );
          }
        })}
      </MenuPopup>
    </Menu>
  );
}

export function SplitSurfaceControl(props: {
  surfaces: readonly RightPanelSurface[];
  secondarySurfaceId?: string | null | undefined;
  splitShortcutLabel?: string | null | undefined;
  onToggleSplit: () => void;
  onOpenKindInSplit?:
    | ((
        kind: "browser" | "simulator" | "code" | "diff" | "files" | "terminal" | "side-chat",
      ) => void)
    | undefined;
  browserAvailable: boolean;
  simulatorAvailable?: boolean | undefined;
  codeAvailable?: boolean | undefined;
  diffAvailable: boolean;
  filesAvailable: boolean;
  sideChatAvailable: boolean;
}) {
  if (props.surfaces.length >= 2 || props.secondarySurfaceId) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-label={
                props.secondarySurfaceId ? "Close split right panel" : "Split right panel"
              }
              aria-pressed={Boolean(props.secondarySurfaceId)}
              data-right-panel-split-toggle
              className={cn(
                "inline-flex size-7 pointer-coarse:size-11 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [-webkit-app-region:no-drag]",
                props.secondarySurfaceId
                  ? "bg-[var(--gold-tint)] text-foreground"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
              onClick={props.onToggleSplit}
            >
              <Columns2 className="size-3.5" />
            </button>
          }
        />
        <TooltipPopup side="bottom">
          {props.secondarySurfaceId ? "Close split pane" : "Split pane"}
          {props.splitShortcutLabel ? ` (${props.splitShortcutLabel})` : ""}
        </TooltipPopup>
      </Tooltip>
    );
  }

  if (!props.onOpenKindInSplit) return null;

  return (
    <Menu>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              aria-label="Open surface in split pane"
              data-right-panel-split-toggle
              className="inline-flex size-7 pointer-coarse:size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [-webkit-app-region:no-drag]"
            >
              <Columns2 className="size-3.5" />
            </MenuTrigger>
          }
        />
        <TooltipPopup side="bottom">Open in split pane</TooltipPopup>
      </Tooltip>
      <MenuPopup align="end" side="bottom" sideOffset={6} className="min-w-44">
        {rightPanelNewSurfaceKinds(false)
          .filter(
            (
              kind,
            ): kind is
              | "browser"
              | "simulator"
              | "terminal"
              | "code"
              | "files"
              | "diff"
              | "side-chat" => {
              if (kind === "artifact") return false;
              const loneSurface = props.surfaces[0];
              if (!loneSurface) return true;
              // Singleton kinds already open as the lone tab cannot split with themselves.
              if (kind === "diff" && loneSurface.kind === "diff") return false;
              if (kind === "code" && loneSurface.kind === "code") return false;
              if (kind === "files" && loneSurface.kind === "files") return false;
              if (kind === "terminal" && loneSurface.kind === "terminal") return false;
              if (
                kind === "simulator" &&
                loneSurface.kind === "simulator" &&
                loneSurface.resourceId === null
              ) {
                return false;
              }
              return true;
            },
          )
          .map((kind) => {
            switch (kind) {
              case "browser":
                return (
                  <SurfaceMenuItem
                    key={kind}
                    available={props.browserAvailable}
                    disabledReason={SURFACE_DISABLED_REASONS.browser}
                    onClick={() => props.onOpenKindInSplit?.("browser")}
                  >
                    <Globe2 />
                    Browser
                  </SurfaceMenuItem>
                );
              case "simulator":
                return (
                  <SurfaceMenuItem
                    key={kind}
                    available={props.simulatorAvailable ?? props.browserAvailable}
                    disabledReason={SURFACE_DISABLED_REASONS.simulator}
                    onClick={() => props.onOpenKindInSplit?.("simulator")}
                  >
                    <Smartphone />
                    Simulator
                  </SurfaceMenuItem>
                );
              case "terminal":
                return (
                  <SurfaceMenuItem
                    key={kind}
                    available
                    onClick={() => props.onOpenKindInSplit?.("terminal")}
                  >
                    <TerminalSquare />
                    Terminal
                  </SurfaceMenuItem>
                );
              case "code":
                return (
                  <SurfaceMenuItem
                    key={kind}
                    available={props.codeAvailable ?? props.filesAvailable}
                    disabledReason={SURFACE_DISABLED_REASONS.code}
                    onClick={() => props.onOpenKindInSplit?.("code")}
                  >
                    <Code2 />
                    Code
                  </SurfaceMenuItem>
                );
              case "files":
                return (
                  <SurfaceMenuItem
                    key={kind}
                    available={props.filesAvailable}
                    disabledReason={SURFACE_DISABLED_REASONS.files}
                    onClick={() => props.onOpenKindInSplit?.("files")}
                  >
                    <Files />
                    Files
                  </SurfaceMenuItem>
                );
              case "diff":
                return (
                  <SurfaceMenuItem
                    key={kind}
                    available={props.diffAvailable}
                    disabledReason={SURFACE_DISABLED_REASONS.diff}
                    onClick={() => props.onOpenKindInSplit?.("diff")}
                  >
                    <FileDiff />
                    Diff
                  </SurfaceMenuItem>
                );
              case "side-chat":
                return (
                  <SurfaceMenuItem
                    key={kind}
                    available={props.sideChatAvailable}
                    disabledReason={SURFACE_DISABLED_REASONS.sideChat}
                    onClick={() => props.onOpenKindInSplit?.("side-chat")}
                  >
                    <MessagesSquare />
                    Side Chat
                  </SurfaceMenuItem>
                );
            }
          })}
      </MenuPopup>
    </Menu>
  );
}
