import {
  type EnvironmentId,
  type ServerProvider,
  ThreadId,
  OrchestrationThreadActivity,
} from "@t3tools/contracts";
import { type EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import { type ReactNode } from "react";
import { type TimelineThreadScrollMemory } from "../chat/timelineScrollAnchoring";
import { type Thread, type ThreadShell } from "../../types";
import { type RightPanelSurface } from "../../rightPanelStore";

import { type DraftId } from "../../composerDraftStore";
import { type ChatOverviewTerminalEntry } from "../chat/ChatOverviewPanel";
import { type ChatLoadTransitionPhase } from "@t3tools/shared/chatLoadOverlay";
import { type ThreadSyncPhase } from "../../threadSync";

export const EMPTY_ACTIVITIES: OrchestrationThreadActivity[] = [];
export const NO_PENDING_MESSAGE_IDS: ReadonlySet<string> = new Set();
export const EMPTY_PROVIDERS: ServerProvider[] = [];
export const EMPTY_PROVIDER_SKILLS: ServerProvider["skills"] = [];
export const EMPTY_PROVIDER_SLASH_COMMANDS: ServerProvider["slashCommands"] = [];

export type SideChatSurface = Extract<RightPanelSurface, { kind: "side-chat" }>;

/** How many side chats one close archives at a time. */
export const SIDE_CHAT_ARCHIVE_CONCURRENCY = 4;

export const observedAuthoritativeThreadSettings = new Map<string, string>();
export const timelineThreadScrollMemory = new Map<string, TimelineThreadScrollMemory>();
export const EMPTY_PENDING_FILE_SURFACE_IDS: ReadonlySet<string> = new Set();

export type EnvironmentUnavailableState = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: EnvironmentConnectionPresentation;
};

export type ThreadPlanCatalogEntry = Pick<Thread, "id" | "proposedPlans">;
export const EMPTY_OVERVIEW_SIDE_CHATS: ReadonlyArray<ThreadShell> = [];
export const EMPTY_OVERVIEW_TERMINALS: ReadonlyArray<ChatOverviewTerminalEntry> = [];

export type ChatViewProps =
  | {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      onDiffPanelOpen?: () => void;
      reserveTitleBarControlInset?: boolean;
      forceExpandedMobileComposer?: boolean;
      embeddedSideChat?: boolean;
      /** The right panel holding this embedded side chat fills the window. */
      embeddedPanelMaximized?: boolean;
      hideWorkspaceHeader?: boolean;
      projectScriptsPortalTarget?: HTMLElement | null;
      chatColumnHeader?: ReactNode;
      /** Agent threads keep Chat in the main column and open terminals and side chats in the right panel. */
      agentSurfaces?: boolean;
      /** Owning agent id when rendered on `/agents/$environmentId/$agentId`, so route search updates stay in place. */
      agentId?: string;
      /** The agent's notification area. Undefined uses the shared inbox preview. */
      notificationCard?: ReactNode;
      threadSyncPhase?: ThreadSyncPhase | null;
      /** True while the environment shell bootstrap snapshot has not arrived yet. */
      awaitingBootstrap?: boolean;
      /** Skip the initial blank/fade transition when promoting an already-visible draft thread. */
      skipInitialLoadTransition?: boolean;
      artifactId?: string;
      routeKind: "server";
      draftId?: never;
    }
  | {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      onDiffPanelOpen?: () => void;
      reserveTitleBarControlInset?: boolean;
      forceExpandedMobileComposer?: boolean;
      embeddedSideChat?: boolean;
      /** The right panel holding this embedded side chat fills the window. */
      embeddedPanelMaximized?: boolean;
      hideWorkspaceHeader?: boolean;
      projectScriptsPortalTarget?: HTMLElement | null;
      chatColumnHeader?: ReactNode;
      agentSurfaces?: boolean;
      agentId?: never;
      threadSyncPhase?: never;
      artifactId?: never;
      routeKind: "draft";
      draftId: DraftId;
    };

export interface TerminalLaunchContext {
  threadId: ThreadId;
  cwd: string;
  worktreePath: string | null;
}

// Errors surface through two maps (draft-keyed and thread-keyed) whose entries
// can race around promotion, so each write carries its time to let the latest
// one win when they collide.
export type LocalThreadErrorEntry = {
  readonly message: string | null;
  readonly at: number;
};

export type ChatViewContentProps = ChatViewProps & {
  readonly chatTransitionPhase: ChatLoadTransitionPhase;
  readonly chatTransitionExpired: boolean;
  readonly onChatTransitionSettle: (settledThreadKey: string) => void;
};
