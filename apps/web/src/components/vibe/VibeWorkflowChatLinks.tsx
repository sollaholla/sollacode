import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type {
  VibeItemWorkflowChats,
  VibeWorkflowChatEntry,
  VibeWorkflowChatRole,
} from "@t3tools/shared/vibe";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import {
  ChevronDownIcon,
  CloudUploadIcon,
  CompassIcon,
  ExternalLinkIcon,
  HammerIcon,
  RocketIcon,
  ShieldCheckIcon,
} from "lucide-react";

import { buildThreadRouteParams } from "../../threadRoutes";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { VIBE_CARD_LINK_CONTROL_CLASS, VIBE_DETAIL_ACTION_CONTROL_CLASS } from "./vibeCardControls";

export function VibeWorkflowRoleIcon({
  role,
  className,
}: {
  readonly role: VibeWorkflowChatRole;
  readonly className?: string;
}) {
  switch (role) {
    case "builder":
      return (
        <HammerIcon
          className={cn("size-3 shrink-0 text-sky-600 dark:text-sky-400", className)}
          aria-hidden="true"
        />
      );
    case "advisor":
      return (
        <CompassIcon
          className={cn("size-3 shrink-0 text-violet-600 dark:text-violet-400", className)}
          aria-hidden="true"
        />
      );
    case "reviewer":
      return (
        <ShieldCheckIcon
          className={cn("size-3 shrink-0 text-violet-600 dark:text-violet-400", className)}
          aria-hidden="true"
        />
      );
    case "release":
      return (
        <RocketIcon
          className={cn("size-3 shrink-0 text-emerald-600 dark:text-emerald-400", className)}
          aria-hidden="true"
        />
      );
    case "deploy":
      return (
        <CloudUploadIcon
          className={cn("size-3 shrink-0 text-sky-600 dark:text-sky-400", className)}
          aria-hidden="true"
        />
      );
  }
}

/**
 * Content for an "Open <role> chat" `Button`: the role's icon, a label that truncates
 * when the button is allowed to shrink, then a muted external-link glyph. Every
 * role-chat button renders through this so the icons never swap sides between roles.
 */
export function VibeRoleChatButtonContent({
  role,
  children,
}: {
  readonly role: VibeWorkflowChatRole;
  readonly children: ReactNode;
}) {
  return (
    <>
      <VibeWorkflowRoleIcon role={role} />
      <span className="min-w-0 truncate">{children}</span>
      <ExternalLinkIcon
        className="size-3 shrink-0 text-muted-foreground opacity-70"
        aria-hidden="true"
      />
    </>
  );
}

const COMPACT_CHAT_LINK_CLASS = VIBE_CARD_LINK_CONTROL_CLASS;

function primaryChatToneClass(chat: VibeWorkflowChatEntry): string {
  if (!chat.active) {
    return "border-border/80 bg-background/80 text-foreground/90 hover:border-primary/40 hover:bg-accent hover:text-foreground";
  }
  switch (chat.role) {
    case "reviewer":
    case "advisor":
      return "border-violet-500/35 bg-violet-500/10 text-violet-800 hover:bg-violet-500/18 dark:text-violet-200";
    case "release":
      return "border-emerald-500/35 bg-emerald-500/10 text-emerald-800 hover:bg-emerald-500/18 dark:text-emerald-200";
    case "builder":
    case "deploy":
      return "border-sky-500/35 bg-sky-500/10 text-sky-800 hover:bg-sky-500/18 dark:text-sky-200";
  }
}

/**
 * Compact 1-to-2 tap workflow chat shortcut strip rendered on Vibe board cards.
 * Shows the current stage's chat directly (1 tap) and groups all associated chats
 * (Builder, Advisor, Reviewer, Release, Deploy) behind a clearly labeled menu when
 * more than one chat exists.
 */
export function VibeCardWorkflowChatActions({
  environmentId,
  itemTitle,
  workflowChats,
}: {
  readonly environmentId: EnvironmentId;
  readonly itemTitle: string;
  readonly workflowChats: VibeItemWorkflowChats;
}) {
  const { chats, primaryChat } = workflowChats;
  if (!primaryChat || chats.length === 0) return null;

  return (
    <div
      data-slot="vibe-card-workflow-chats"
      className="flex min-w-0 max-w-full flex-wrap items-center gap-1"
    >
      <Link
        to="/$environmentId/$threadId"
        search={
          primaryChat.role === "builder"
            ? {}
            : { vibeParent: chats.find((c) => c.role === "builder")?.threadId }
        }
        params={buildThreadRouteParams(scopeThreadRef(environmentId, primaryChat.threadId))}
        aria-label={`Open ${primaryChat.label} for ${itemTitle}`}
        onClick={(event) => event.stopPropagation()}
        className={cn(COMPACT_CHAT_LINK_CLASS, primaryChatToneClass(primaryChat))}
      >
        <VibeWorkflowRoleIcon role={primaryChat.role} className="size-2.5" />
        <span className="min-w-0 truncate">{primaryChat.label}</span>
        {primaryChat.detail ? (
          <>
            {" "}
            <span className="shrink-0 tabular-nums opacity-75">{primaryChat.detail}</span>
          </>
        ) : null}
        <ExternalLinkIcon className="size-2.5 shrink-0 opacity-65" aria-hidden="true" />
      </Link>

      {chats.length > 1 ? (
        <Menu>
          <MenuTrigger
            aria-label={`All workflow chats for ${itemTitle}`}
            onClick={(event) => event.stopPropagation()}
            className={cn(
              COMPACT_CHAT_LINK_CLASS,
              "cursor-pointer border-border/80 bg-muted/40 text-muted-foreground hover:border-foreground/30 hover:bg-accent hover:text-foreground",
            )}
          >
            <span>Chats</span>
            <span className="tabular-nums opacity-80">{chats.length}</span>
            <ChevronDownIcon className="size-2.5 shrink-0 opacity-75" aria-hidden="true" />
          </MenuTrigger>
          <MenuPopup align="start" side="bottom" className="min-w-48">
            <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
              Workflow chats
            </div>
            {chats.map((chat) => (
              <MenuItem
                key={`${chat.role}:${chat.threadId}`}
                render={
                  <Link
                    to="/$environmentId/$threadId"
                    search={
                      chat.role === "builder"
                        ? {}
                        : { vibeParent: chats.find((c) => c.role === "builder")?.threadId }
                    }
                    params={buildThreadRouteParams(scopeThreadRef(environmentId, chat.threadId))}
                    onClick={(event) => event.stopPropagation()}
                  />
                }
              >
                <VibeWorkflowRoleIcon role={chat.role} className="size-3.5" />
                <span className="min-w-0 flex-1 truncate">
                  {chat.label}
                  {chat.detail ? ` (${chat.detail})` : ""}
                </span>
                {chat.active ? (
                  <span className="shrink-0 rounded-full bg-primary/12 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                    Active
                  </span>
                ) : (
                  <ExternalLinkIcon
                    className="size-3 shrink-0 text-muted-foreground opacity-70"
                    aria-hidden="true"
                  />
                )}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      ) : null}
    </div>
  );
}

const DETAIL_CHAT_BUTTON_CLASS = cn(
  VIBE_DETAIL_ACTION_CONTROL_CLASS,
  "border shadow-none transition-colors border-border/80 bg-secondary text-secondary-foreground hover:border-foreground/20 hover:bg-secondary/85",
);

/**
 * Plainly labeled workflow chat links used in Vibe item detail panels and Release
 * preview cards so every associated chat (Builder, Advisor, Review, Release, Deploy)
 * is directly reachable without digging through nested sections.
 */
export function VibeWorkflowChatStrip({
  environmentId,
  chats,
  onOpenThread,
  ariaLabel = "Agent chats",
  buttonClassName,
  className,
}: {
  readonly environmentId: EnvironmentId;
  readonly chats: ReadonlyArray<VibeWorkflowChatEntry>;
  readonly onOpenThread?: ((threadId: ThreadId, parent?: ThreadId) => void) | undefined;
  readonly ariaLabel?: string;
  readonly buttonClassName?: string;
  readonly className?: string;
}) {
  if (chats.length === 0) return null;

  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={cn("flex flex-wrap items-center gap-1.5", className)}
    >
      {chats.map((chat) =>
        onOpenThread ? (
          <Button
            key={`${chat.role}:${chat.threadId}`}
            type="button"
            size="xs"
            variant="secondary"
            className={cn(DETAIL_CHAT_BUTTON_CLASS, buttonClassName)}
            onClick={() => {
              const parent = chats.find((c) => c.role === "builder")?.threadId;
              if (parent && parent !== chat.threadId) onOpenThread(chat.threadId, parent);
              else onOpenThread(chat.threadId);
            }}
          >
            <VibeWorkflowRoleIcon role={chat.role} />
            <span>{chat.label}</span>
            {chat.detail ? (
              <>
                {" "}
                <span className="tabular-nums text-[10px] text-muted-foreground">
                  {chat.detail}
                </span>
              </>
            ) : null}
            <ExternalLinkIcon
              className="size-3 text-muted-foreground opacity-70"
              aria-hidden="true"
            />
          </Button>
        ) : (
          <Button
            key={`${chat.role}:${chat.threadId}`}
            size="xs"
            variant="secondary"
            className={cn(DETAIL_CHAT_BUTTON_CLASS, buttonClassName)}
            render={
              <Link
                to="/$environmentId/$threadId"
                search={
                  chat.role === "builder"
                    ? {}
                    : { vibeParent: chats.find((c) => c.role === "builder")?.threadId }
                }
                params={buildThreadRouteParams(scopeThreadRef(environmentId, chat.threadId))}
              />
            }
          >
            <VibeWorkflowRoleIcon role={chat.role} />
            <span>{chat.label}</span>
            {chat.detail ? (
              <>
                {" "}
                <span className="tabular-nums text-[10px] text-muted-foreground">
                  {chat.detail}
                </span>
              </>
            ) : null}
            <ExternalLinkIcon
              className="size-3 text-muted-foreground opacity-70"
              aria-hidden="true"
            />
          </Button>
        ),
      )}
    </div>
  );
}
