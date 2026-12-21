import { useVibeItemChats } from "../state/vibeItemChats";
import { projectVibeChat } from "../vibeItemChats";
import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import { createFileRoute, useLocation, useNavigate } from "@tanstack/react-router";
import { resolveChatNavigation } from "@t3tools/client-runtime/state/chat-navigation";
import type { EnvironmentId } from "@t3tools/contracts";
import { CHAT_LOAD_INDICATOR_DELAY_MS } from "@t3tools/shared/chatLoadOverlay";
import { Suspense, useEffect, useMemo, useState } from "react";

import { finalizePromotedDraftThreadByRef, useComposerDraftStore } from "../composerDraftStore";
import { useArchivedThreadSnapshots } from "../lib/archivedThreadsState";
import {
  buildThreadRouteParams,
  canonicalizeOrchestratorThreadRef,
  resolveThreadRouteRef,
  resolveThreadRouteRenderState,
} from "../threadRoutes";
import { resolveThreadSyncPhase } from "../threadSync";
import { SidebarInset } from "~/components/ui/sidebar";
import {
  readThreadShell,
  useEnvironmentThreadRefs,
  useThreadDetail,
  useThreadShell,
  useThreadStatus,
} from "../state/entities";
import { vmAgentEnvironment } from "../state/vmAgents";
import { useEnvironmentQuery } from "../state/query";
import { environmentShell } from "../state/shell";
import { usePrimaryEnvironmentId } from "../state/environments";
import { LazyChatView } from "../lazyChatView";
import { ChatLoadIndicator } from "../components/chat/ChatLoadOverlay";
import { PaneLoadingState } from "../components/PaneLoadingState";
import { useRightPanelStore } from "../rightPanelStore";
import { sideChatDisplayTitle, wasSideChatPromotedHere } from "../sideChat";

const EMPTY_ARCHIVED_LOOKUP_ENVIRONMENT_IDS: ReadonlyArray<EnvironmentId> = Object.freeze([]);

function RouteDelayedChatLoadingCanvas() {
  const [showIndicator, setShowIndicator] = useState(false);

  useEffect(() => {
    const timer = globalThis.setTimeout(() => {
      setShowIndicator(true);
    }, CHAT_LOAD_INDICATOR_DELAY_MS);
    return () => globalThis.clearTimeout(timer);
  }, []);

  return (
    <div className="relative flex min-h-0 flex-1 bg-background">
      <ChatLoadIndicator visible={showIndicator} />
    </div>
  );
}

function ChatThreadRouteView() {
  const navigate = useNavigate();
  const artifact = useLocation({
    select: (location) => {
      const value = (location.search as Record<string, unknown>).artifact;
      return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 128
        ? value.trim()
        : undefined;
    },
  });
  const requestedThreadRef = Route.useParams({
    select: (params) => resolveThreadRouteRef(params),
  });
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const threadRef = canonicalizeOrchestratorThreadRef(requestedThreadRef, primaryEnvironmentId);
  const routeNeedsCanonicalEnvironment =
    requestedThreadRef !== null &&
    threadRef !== null &&
    requestedThreadRef.environmentId !== threadRef.environmentId;
  const shell = useEnvironmentQuery(
    threadRef === null ? null : environmentShell.stateAtom(threadRef.environmentId),
  );
  const serverThreadShell = useThreadShell(threadRef);
  const serverThreadDetail = useThreadDetail(threadRef);
  const serverThreadStatus = useThreadStatus(threadRef);
  const environmentThreadRefs = useEnvironmentThreadRefs(threadRef?.environmentId ?? null);
  const bootstrapComplete = shell.data?.snapshot._tag === "Some";
  const environmentHasServerThreads = environmentThreadRefs.length > 0;
  const draftThreadExists = useComposerDraftStore((store) =>
    threadRef ? store.getDraftThreadByRef(threadRef) !== null : false,
  );
  const draftThread = useComposerDraftStore((store) =>
    threadRef ? store.getDraftThreadByRef(threadRef) : null,
  );
  const environmentHasDraftThreads = useComposerDraftStore((store) => {
    if (!threadRef) {
      return false;
    }
    return store.hasDraftThreadsInEnvironment(threadRef.environmentId);
  });
  const needsArchivedLookup =
    threadRef !== null &&
    bootstrapComplete &&
    serverThreadShell === null &&
    serverThreadDetail === null &&
    serverThreadStatus !== "deleted" &&
    !draftThreadExists;
  const archivedLookupEnvironmentIds = useMemo(
    () =>
      needsArchivedLookup && threadRef !== null
        ? [threadRef.environmentId]
        : EMPTY_ARCHIVED_LOOKUP_ENVIRONMENT_IDS,
    [needsArchivedLookup, threadRef],
  );
  const archivedSnapshots = useArchivedThreadSnapshots(archivedLookupEnvironmentIds);
  const archivedThreadShell = useMemo(() => {
    if (!needsArchivedLookup || threadRef === null) {
      return null;
    }
    const entry = archivedSnapshots.snapshots.find(
      (snapshot) => snapshot.environmentId === threadRef.environmentId,
    );
    return entry?.snapshot.threads.find((thread) => thread.id === threadRef.threadId) ?? null;
  }, [archivedSnapshots.snapshots, needsArchivedLookup, threadRef]);
  const serverThreadShellExists = serverThreadShell !== null || archivedThreadShell !== null;
  const archivedLookupPending =
    needsArchivedLookup &&
    archivedThreadShell === null &&
    (archivedSnapshots.isLoading ||
      (archivedSnapshots.error === null && archivedSnapshots.snapshots.length === 0));
  const renderState = resolveThreadRouteRenderState({
    bootstrapComplete,
    serverThreadShellExists,
    serverThreadDetailExists: serverThreadDetail !== null,
    serverThreadDetailDeleted: serverThreadStatus === "deleted",
    draftThreadExists,
    archivedLookupPending,
  });
  const threadSyncPhase = resolveThreadSyncPhase({
    detailExists: serverThreadDetail !== null,
    shellExists: serverThreadShellExists,
    status: serverThreadStatus,
  });
  const serverThreadExists = serverThreadDetail !== null || serverThreadShell !== null;
  // A side chat lives in its main chat's panel. Links from search,
  // notifications or anywhere else name the side chat itself, so walk up to
  // its root live owner and open that side chat's tab instead of orphaning it.
  const rawThread = serverThreadShell ?? serverThreadDetail;
  const { groups } = useVibeItemChats(threadRef?.environmentId);
  const preferred = useLocation({
    select: (location) => (location.search as Record<string, unknown>).vibeParent,
  });
  const routeThread = useMemo(
    () =>
      rawThread
        ? projectVibeChat(rawThread, groups, typeof preferred === "string" ? preferred : null)
        : null,
    [rawThread, groups, preferred],
  );
  const sideChatNavigation = useMemo(
    () =>
      threadRef !== null && routeThread !== null
        ? resolveChatNavigation({
            targetRef: threadRef,
            getThread: (ref) =>
              ref.environmentId === threadRef.environmentId && ref.threadId === threadRef.threadId
                ? routeThread
                : readThreadShell(ref),
            wasSideChatPromoted: wasSideChatPromotedHere,
          })
        : null,
    [routeThread, threadRef],
  );
  const sideChatParentRef =
    sideChatNavigation?.sideChat !== null ? (sideChatNavigation?.owningRef ?? null) : null;
  const sideChatParentShell = useThreadShell(sideChatParentRef);
  // Without the parent there is no panel to open, and the panel drops archived
  // side chats, so those show on their own rather than leading nowhere.
  const redirectToSideChatParent = sideChatParentRef !== null && sideChatParentShell !== null;
  // An agent's chat belongs on that agent's screen, and so does a side chat of
  // one. Links, search results and notifications name the thread, so every way
  // of opening it lands here: find the agent that owns it and go there.
  const owningThread = redirectToSideChatParent ? sideChatParentShell : routeThread;
  const agentsEnvironmentId =
    threadRef !== null && owningThread !== null && isAgentsProjectId(owningThread.projectId)
      ? threadRef.environmentId
      : null;
  const agentsQuery = useEnvironmentQuery(
    useMemo(
      () =>
        agentsEnvironmentId === null
          ? null
          : vmAgentEnvironment.agents({ environmentId: agentsEnvironmentId, input: {} }),
      [agentsEnvironmentId],
    ),
  );
  const owningThreadId = owningThread?.id ?? null;
  const owningAgentId =
    agentsQuery.data?.type === "snapshot" && owningThreadId !== null
      ? (agentsQuery.data.agents.find((agent) => agent.threadId === owningThreadId)?.vmAgentId ??
        null)
      : null;
  // A registry that failed to load shows the chat as a plain thread rather
  // than holding the person on a loading screen.
  const resolvingOwningAgent =
    agentsEnvironmentId !== null && agentsQuery.data === null && agentsQuery.error === null;
  const environmentHasAnyThreads = environmentHasServerThreads || environmentHasDraftThreads;

  useEffect(() => {
    if (!routeNeedsCanonicalEnvironment || threadRef === null) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
      ...(artifact ? { search: { artifact } } : {}),
      replace: true,
    });
  }, [artifact, navigate, routeNeedsCanonicalEnvironment, threadRef]);

  useEffect(() => {
    if (routeNeedsCanonicalEnvironment || threadRef === null || resolvingOwningAgent) return;
    if (redirectToSideChatParent && sideChatParentRef !== null && routeThread !== null) {
      useRightPanelStore
        .getState()
        .openSideChat(
          sideChatParentRef,
          threadRef.threadId,
          sideChatDisplayTitle(routeThread.title),
        );
    }
    if (owningAgentId !== null) {
      void navigate({
        to: "/agents/$environmentId/$agentId",
        params: { environmentId: threadRef.environmentId, agentId: owningAgentId },
        ...(artifact ? { search: { artifact } } : {}),
        replace: true,
      });
    } else if (redirectToSideChatParent && sideChatParentRef !== null) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(sideChatParentRef),
        replace: true,
      });
    }
  }, [
    artifact,
    navigate,
    owningAgentId,
    redirectToSideChatParent,
    resolvingOwningAgent,
    routeNeedsCanonicalEnvironment,
    routeThread,
    sideChatParentRef,
    threadRef,
  ]);

  useEffect(() => {
    if (!threadRef || !bootstrapComplete) {
      return;
    }

    if (renderState === "missing" && environmentHasAnyThreads) {
      void navigate({ to: "/", replace: true });
    }
  }, [bootstrapComplete, environmentHasAnyThreads, navigate, renderState, threadRef]);

  useEffect(() => {
    if (!threadRef || !serverThreadExists || !draftThread) {
      return;
    }
    finalizePromotedDraftThreadByRef(threadRef);
  }, [draftThread, serverThreadExists, threadRef]);

  if (!threadRef) {
    return null;
  }

  if (redirectToSideChatParent || resolvingOwningAgent || owningAgentId !== null) {
    return (
      <SidebarInset className="h-svh min-h-0 overflow-hidden overscroll-y-none bg-background text-foreground md:h-dvh">
        <PaneLoadingState
          label={redirectToSideChatParent ? "Opening side chat…" : "Opening agent…"}
        />
      </SidebarInset>
    );
  }

  return (
    <SidebarInset className="h-svh min-h-0 overflow-hidden overscroll-y-none bg-background text-foreground md:h-dvh">
      {renderState === "ready" || renderState === "loading" ? (
        <Suspense fallback={<RouteDelayedChatLoadingCanvas />}>
          <LazyChatView
            environmentId={threadRef.environmentId}
            threadId={threadRef.threadId}
            routeKind="server"
            threadSyncPhase={threadSyncPhase}
            awaitingBootstrap={!bootstrapComplete}
            skipInitialLoadTransition={draftThread !== null}
            {...(artifact ? { artifactId: artifact } : {})}
          />
        </Suspense>
      ) : null}
    </SidebarInset>
  );
}

export const Route = createFileRoute("/_chat/$environmentId/$threadId")({
  component: ChatThreadRouteView,
});
