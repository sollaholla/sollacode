import { vibeItemChatsAtom } from "../state/vibeItemChats";
import { projectVibeChat, isVibeItemChat } from "../vibeItemChats";
import { useRouter } from "@tanstack/react-router";
import { resolveChatNavigation } from "@t3tools/client-runtime/state/chat-navigation";
import { type EnvironmentId, type ScopedThreadRef, type ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useCallback } from "react";

import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { readThreadShell } from "../state/entities";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useRightPanelStore } from "../rightPanelStore";
import { sideChatDisplayTitle, wasSideChatPromotedHere } from "../sideChat";
import { vmAgentEnvironment } from "../state/vmAgents";
import { buildThreadRouteParams, canonicalizeOrchestratorThreadRef } from "../threadRoutes";
import { collapseSenderSideChats } from "./senderThreadNavigation";

function readCachedOwningAgentId(
  environmentId: EnvironmentId,
  owningThreadId: ThreadId,
): string | null {
  const result = appAtomRegistry.get(vmAgentEnvironment.agents({ environmentId, input: {} }));
  const snapshot = Option.getOrNull(AsyncResult.value(result));
  if (snapshot?.type !== "snapshot") return null;
  return snapshot.agents.find((agent) => agent.threadId === owningThreadId)?.vmAgentId ?? null;
}

export interface ChatNavigationRouter {
  readonly navigate: (
    options:
      | {
          readonly to: "/$environmentId/$threadId";
          readonly params: { readonly environmentId: string; readonly threadId: string };
        }
      | {
          readonly to: "/agents/$environmentId/$agentId";
          readonly params: { readonly environmentId: string; readonly agentId: string };
        },
  ) => unknown;
}

/**
 * Opens `targetRef` using the app's canonical chat navigation:
 * - Live side chats (including nested side chats) open inside their owning
 *   parent's right panel instead of mounting orphaned as top-level threads.
 *   If the owning thread is already active, the side chat focuses in place.
 * - Custom agent chats route to `/agents/$environmentId/$agentId` when known.
 * - Navigating to a main/parent chat from inside a side chat collapses the
 *   side-chat panel without closing its tabs so the main chat is revealed.
 */
export function navigateToChat(input: {
  readonly targetRef: ScopedThreadRef;
  readonly currentRouteOwnerRef: ScopedThreadRef | null;
  readonly router: ChatNavigationRouter | null | undefined;
}): void {
  const primaryEnvironmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  const canonicalTarget =
    canonicalizeOrchestratorThreadRef(input.targetRef, primaryEnvironmentId) ?? input.targetRef;

  const resolved = resolveChatNavigation({
    targetRef: canonicalTarget,
    getThread: (ref) => {
      const thread = readThreadShell(ref);
      if (!thread || !isVibeItemChat(thread.id)) return thread;
      const preferred =
        input.currentRouteOwnerRef?.environmentId === ref.environmentId
          ? input.currentRouteOwnerRef.threadId
          : null;
      return projectVibeChat(
        thread,
        appAtomRegistry.get(vibeItemChatsAtom(ref.environmentId)).groups,
        preferred,
      );
    },
    wasSideChatPromoted: wasSideChatPromotedHere,
    getOwningAgentId: (owningThreadId) =>
      readCachedOwningAgentId(canonicalTarget.environmentId, owningThreadId),
  });

  const owningRef =
    canonicalizeOrchestratorThreadRef(resolved.owningRef, primaryEnvironmentId) ??
    resolved.owningRef;
  const sameOwnerRoute =
    input.currentRouteOwnerRef !== null &&
    input.currentRouteOwnerRef.environmentId === owningRef.environmentId &&
    input.currentRouteOwnerRef.threadId === owningRef.threadId;

  if (resolved.sideChat !== null) {
    useRightPanelStore
      .getState()
      .openSideChat(
        owningRef,
        resolved.sideChat.threadId,
        sideChatDisplayTitle(resolved.sideChat.title),
      );
    if (sameOwnerRoute) {
      return;
    }
  } else {
    collapseSenderSideChats(input.currentRouteOwnerRef, owningRef);
    if (sameOwnerRoute) {
      return;
    }
  }

  if (!input.router) return;

  if (resolved.owningAgentId !== null) {
    void input.router.navigate({
      to: "/agents/$environmentId/$agentId",
      params: {
        environmentId: owningRef.environmentId,
        agentId: resolved.owningAgentId,
      },
    });
    return;
  }

  void input.router.navigate({
    to: "/$environmentId/$threadId",
    params: buildThreadRouteParams(owningRef),
  });
}

/** Click-time chat navigation callback with zero per-row shell subscriptions. */
export function useNavigateToChat(currentRouteOwnerRef: ScopedThreadRef | null) {
  const router = useRouter({ warn: false });
  return useCallback(
    (targetRef: ScopedThreadRef) => {
      navigateToChat({ targetRef, currentRouteOwnerRef, router });
    },
    [currentRouteOwnerRef, router],
  );
}
