import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, type ScopedThreadRef, type ThreadId } from "@t3tools/contracts";
import type { DraftId } from "./composerDraftStore";

export type ThreadRouteTarget =
  | {
      kind: "server";
      threadRef: ScopedThreadRef;
    }
  | {
      kind: "draft";
      draftId: DraftId;
    };

type DraftThreadRouteState = {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  promotedTo?: ScopedThreadRef | null;
};

export type ThreadRouteRenderState = "loading" | "ready" | "missing";

export function resolveThreadRouteRenderState(input: {
  bootstrapComplete: boolean;
  serverThreadShellExists: boolean;
  serverThreadDetailExists: boolean;
  serverThreadDetailDeleted: boolean;
  draftThreadExists: boolean;
  archivedLookupPending?: boolean;
}): ThreadRouteRenderState {
  if (!input.bootstrapComplete) {
    return "loading";
  }
  if (input.serverThreadDetailExists || input.draftThreadExists) {
    return "ready";
  }
  if (input.serverThreadDetailDeleted) {
    return "missing";
  }
  if (input.serverThreadShellExists || input.archivedLookupPending) {
    return "loading";
  }
  return "missing";
}

/**
 * Decides how a route looks for a chat that isn't in the live list. The archived list may
 * have loaded before the server archived this chat, so a miss is only believed after one
 * refresh; until then the lookup stays pending.
 */
export function resolveArchivedThreadLookup(input: {
  /** The chat is in neither the live list nor a loaded detail. */
  needed: boolean;
  found: boolean;
  isLoading: boolean;
  failed: boolean;
  loaded: boolean;
  /** The list was already refreshed for this chat. */
  refreshed: boolean;
}): { readonly pending: boolean; readonly shouldRefresh: boolean } {
  if (!input.needed || input.found) return { pending: false, shouldRefresh: false };
  if (input.isLoading) return { pending: true, shouldRefresh: false };
  if (input.failed) return { pending: false, shouldRefresh: false };
  if (!input.loaded) return { pending: true, shouldRefresh: false };
  return { pending: !input.refreshed, shouldRefresh: !input.refreshed };
}

export function buildThreadRouteParams(ref: ScopedThreadRef): {
  environmentId: EnvironmentId;
  threadId: ThreadId;
} {
  return {
    environmentId: ref.environmentId,
    threadId: ref.threadId,
  };
}

/** Keeps stale/deep orchestrator routes pinned to the app's primary environment. */
export function canonicalizeOrchestratorThreadRef(
  ref: ScopedThreadRef | null,
  primaryEnvironmentId: EnvironmentId | null,
): ScopedThreadRef | null {
  if (
    ref === null ||
    primaryEnvironmentId === null ||
    !isOrchestratorThreadId(ref.threadId) ||
    ref.environmentId === primaryEnvironmentId
  ) {
    return ref;
  }
  return scopeThreadRef(primaryEnvironmentId, ref.threadId);
}

export function buildDraftThreadRouteParams(draftId: DraftId): {
  draftId: DraftId;
} {
  return { draftId };
}

export function resolveThreadRouteRef(
  params: Partial<Record<"environmentId" | "threadId", string | undefined>>,
): ScopedThreadRef | null {
  if (!params.environmentId || !params.threadId) {
    return null;
  }

  return scopeThreadRef(params.environmentId as EnvironmentId, params.threadId as ThreadId);
}

export function resolveThreadRouteTarget(
  params: Partial<Record<"environmentId" | "threadId" | "draftId", string | undefined>>,
): ThreadRouteTarget | null {
  if (params.environmentId && params.threadId) {
    return {
      kind: "server",
      threadRef: scopeThreadRef(params.environmentId as EnvironmentId, params.threadId as ThreadId),
    };
  }

  if (!params.draftId) {
    return null;
  }

  return {
    kind: "draft",
    draftId: params.draftId as DraftId,
  };
}

export function resolveAgentRouteParams(
  params: Partial<Record<"environmentId" | "agentId", string | undefined>>,
  primaryEnvironmentId: EnvironmentId | null,
): { readonly environmentId: EnvironmentId; readonly agentId: string } | null {
  if (!params.agentId) {
    return null;
  }
  const environmentId = params.environmentId
    ? EnvironmentId.make(params.environmentId)
    : primaryEnvironmentId;
  if (!environmentId) {
    return null;
  }
  return { environmentId, agentId: params.agentId };
}

export type ArtifactRouteNavigationTarget =
  | {
      readonly to: "/$environmentId/$threadId";
      readonly params: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
      readonly search: { readonly artifact?: string };
      readonly replace: true;
    }
  | {
      readonly to: "/agents/$environmentId/$agentId";
      readonly params: { readonly environmentId: EnvironmentId; readonly agentId: string };
      readonly search: { readonly artifact?: string };
      readonly replace: true;
    };

/**
 * Keeps `?artifact=` route updates on the current workspace route so opening or
 * closing an artifact on an agent route does not unmount `AgentWorkspace` via a
 * thread-route redirect.
 */
export function resolveArtifactRouteNavigation(input: {
  readonly agentSurfaces: boolean;
  readonly agentId: string | null;
  readonly routeThreadRef: ScopedThreadRef;
  readonly artifactId: string | null;
}): ArtifactRouteNavigationTarget | null {
  const search = input.artifactId ? { artifact: input.artifactId } : {};
  if (input.agentSurfaces) {
    if (!input.agentId) return null;
    return {
      to: "/agents/$environmentId/$agentId",
      params: {
        environmentId: input.routeThreadRef.environmentId,
        agentId: input.agentId,
      },
      search,
      replace: true,
    };
  }
  return {
    to: "/$environmentId/$threadId",
    params: buildThreadRouteParams(input.routeThreadRef),
    search,
    replace: true,
  };
}

/**
 * Resolves the thread represented by either a canonical thread route or a
 * draft route whose promotion to a server thread has been recorded.
 */
export function resolveActiveThreadRouteRef(
  target: ThreadRouteTarget | null,
  draftThread: DraftThreadRouteState | null,
): ScopedThreadRef | null {
  if (target?.kind === "server") {
    return target.threadRef;
  }
  if (target?.kind !== "draft" || !draftThread?.promotedTo) {
    return null;
  }
  return draftThread.promotedTo;
}
