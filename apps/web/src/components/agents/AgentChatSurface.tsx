import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useLocation } from "@tanstack/react-router";
import { useMemo, type ReactNode } from "react";

import ChatView from "../ChatView";
import { useThreadDetail, useThreadShell, useThreadStatus } from "../../state/entities";
import { resolveThreadSyncPhase } from "../../threadSync";

/**
 * The agent's chat, rendered with the exact same {@link ChatView} the normal
 * chat and the orchestrator use — model switcher, composer, message timeline,
 * everything — pointed at the agent's dedicated thread. Mirrors the mounting in
 * `_chat.$environmentId.$threadId`.
 */
export function AgentChatSurface(props: {
  readonly environmentId: EnvironmentId;
  readonly agentId: string;
  readonly threadId: ThreadId;
  readonly projectScriptsPortalTarget?: HTMLElement | null;
  /** The agent's header, shown over the chat alone rather than across the right panel. */
  readonly chatColumnHeader?: ReactNode;
  readonly notificationCard?: ReactNode;
}) {
  // An artifact link to an agent's chat is redirected here from the thread
  // route with its `?artifact=` intact; read it the way that route does.
  const artifact = useLocation({
    select: (location) => {
      const value = (location.search as Record<string, unknown>).artifact;
      return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 128
        ? value.trim()
        : undefined;
    },
  });
  const threadRef = useMemo(
    () => scopeThreadRef(props.environmentId, props.threadId),
    [props.environmentId, props.threadId],
  );
  const serverThreadShell = useThreadShell(threadRef);
  const serverThreadDetail = useThreadDetail(threadRef);
  const serverThreadStatus = useThreadStatus(threadRef);
  const threadSyncPhase = resolveThreadSyncPhase({
    detailExists: serverThreadDetail !== null,
    shellExists: serverThreadShell !== null,
    status: serverThreadStatus,
  });

  return (
    <ChatView
      environmentId={props.environmentId}
      agentId={props.agentId}
      threadId={props.threadId}
      routeKind="server"
      {...(artifact ? { artifactId: artifact } : {})}
      threadSyncPhase={threadSyncPhase}
      hideWorkspaceHeader
      chatColumnHeader={props.chatColumnHeader}
      projectScriptsPortalTarget={props.projectScriptsPortalTarget ?? null}
      agentSurfaces
      notificationCard={props.notificationCard}
    />
  );
}
