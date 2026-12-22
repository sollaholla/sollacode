import { describe, expect, it } from "vite-plus/test";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ORCHESTRATOR_THREAD_ID, ThreadId } from "@t3tools/contracts";
import { DraftId } from "./composerDraftStore";

import {
  buildDraftThreadRouteParams,
  buildThreadRouteParams,
  canonicalizeOrchestratorThreadRef,
  resolveActiveThreadRouteRef,
  resolveAgentRouteParams,
  resolveArchivedThreadLookup,
  resolveArtifactRouteNavigation,
  resolveThreadRouteRenderState,
  resolveThreadRouteRef,
  resolveThreadRouteTarget,
} from "./threadRoutes";

describe("threadRoutes", () => {
  it("builds canonical thread route params from a scoped ref", () => {
    const ref = scopeThreadRef("env-1" as never, ThreadId.make("thread-1"));

    expect(buildThreadRouteParams(ref)).toEqual({
      environmentId: "env-1",
      threadId: "thread-1",
    });
  });

  it("canonicalizes only orchestrator routes onto the primary environment", () => {
    const primaryEnvironmentId = EnvironmentId.make("environment-primary");
    const remoteOrchestrator = scopeThreadRef(
      EnvironmentId.make("environment-remote"),
      ORCHESTRATOR_THREAD_ID,
    );
    const ordinaryRemote = scopeThreadRef(
      EnvironmentId.make("environment-remote"),
      ThreadId.make("thread-1"),
    );

    expect(canonicalizeOrchestratorThreadRef(remoteOrchestrator, primaryEnvironmentId)).toEqual({
      environmentId: primaryEnvironmentId,
      threadId: ORCHESTRATOR_THREAD_ID,
    });
    expect(canonicalizeOrchestratorThreadRef(ordinaryRemote, primaryEnvironmentId)).toBe(
      ordinaryRemote,
    );
    expect(canonicalizeOrchestratorThreadRef(remoteOrchestrator, null)).toBe(remoteOrchestrator);
  });

  it("resolves a scoped ref only when both params are present", () => {
    expect(
      resolveThreadRouteRef({
        environmentId: "env-1",
        threadId: "thread-1",
      }),
    ).toEqual({
      environmentId: "env-1",
      threadId: "thread-1",
    });

    expect(resolveThreadRouteRef({ environmentId: "env-1" })).toBeNull();
    expect(resolveThreadRouteRef({ threadId: "thread-1" })).toBeNull();
  });

  it("builds canonical draft route params from a draft id", () => {
    expect(buildDraftThreadRouteParams(DraftId.make("draft-1"))).toEqual({
      draftId: "draft-1",
    });
  });

  it("resolves draft and server route targets", () => {
    expect(
      resolveThreadRouteTarget({
        environmentId: "env-1",
        threadId: "thread-1",
      }),
    ).toEqual({
      kind: "server",
      threadRef: {
        environmentId: "env-1",
        threadId: "thread-1",
      },
    });

    expect(
      resolveThreadRouteTarget({
        draftId: "draft-1",
      }),
    ).toEqual({
      kind: "draft",
      draftId: "draft-1",
    });
  });

  it("resolves the backing thread while a draft route is being promoted", () => {
    const target = resolveThreadRouteTarget({ draftId: "draft-1" });

    expect(
      resolveActiveThreadRouteRef(target, {
        environmentId: "env-1" as never,
        threadId: ThreadId.make("draft-thread"),
        promotedTo: scopeThreadRef("env-2" as never, ThreadId.make("server-thread")),
      }),
    ).toEqual({
      environmentId: "env-2",
      threadId: "server-thread",
    });
  });

  it("does not treat a draft's reserved thread ref as an active sidebar thread", () => {
    const target = resolveThreadRouteTarget({ draftId: "draft-1" });

    expect(
      resolveActiveThreadRouteRef(target, {
        environmentId: "env-1" as never,
        threadId: ThreadId.make("draft-thread"),
        promotedTo: null,
      }),
    ).toBeNull();
  });

  it("keeps shell-only server threads in the loading state", () => {
    expect(
      resolveThreadRouteRenderState({
        bootstrapComplete: true,
        serverThreadShellExists: true,
        serverThreadDetailExists: false,
        serverThreadDetailDeleted: false,
        draftThreadExists: false,
      }),
    ).toBe("loading");
  });

  it("renders server details and local drafts when they are ready", () => {
    expect(
      resolveThreadRouteRenderState({
        bootstrapComplete: true,
        serverThreadShellExists: true,
        serverThreadDetailExists: true,
        serverThreadDetailDeleted: false,
        draftThreadExists: false,
      }),
    ).toBe("ready");
    expect(
      resolveThreadRouteRenderState({
        bootstrapComplete: true,
        serverThreadShellExists: false,
        serverThreadDetailExists: false,
        serverThreadDetailDeleted: false,
        draftThreadExists: true,
      }),
    ).toBe("ready");
  });

  it("distinguishes bootstrap loading from a missing thread", () => {
    expect(
      resolveThreadRouteRenderState({
        bootstrapComplete: false,
        serverThreadShellExists: false,
        serverThreadDetailExists: false,
        serverThreadDetailDeleted: false,
        draftThreadExists: false,
      }),
    ).toBe("loading");
    expect(
      resolveThreadRouteRenderState({
        bootstrapComplete: true,
        serverThreadShellExists: false,
        serverThreadDetailExists: false,
        serverThreadDetailDeleted: false,
        draftThreadExists: false,
      }),
    ).toBe("missing");
  });

  it("keeps loading while checking archived threads for a non-active thread route", () => {
    expect(
      resolveThreadRouteRenderState({
        bootstrapComplete: true,
        serverThreadShellExists: false,
        serverThreadDetailExists: false,
        serverThreadDetailDeleted: false,
        draftThreadExists: false,
        archivedLookupPending: true,
      }),
    ).toBe("loading");
    expect(
      resolveThreadRouteRenderState({
        bootstrapComplete: true,
        serverThreadShellExists: false,
        serverThreadDetailExists: false,
        serverThreadDetailDeleted: false,
        draftThreadExists: false,
        archivedLookupPending: false,
      }),
    ).toBe("missing");
  });

  it("rechecks a stale archived list once before giving up on a chat", () => {
    const lookup = {
      needed: true,
      found: false,
      isLoading: false,
      failed: false,
      loaded: true,
      refreshed: false,
    };
    // The list loaded before the server archived this chat.
    expect(resolveArchivedThreadLookup(lookup)).toEqual({ pending: true, shouldRefresh: true });
    const refreshed = { ...lookup, refreshed: true };
    expect(resolveArchivedThreadLookup({ ...refreshed, isLoading: true })).toEqual({
      pending: true,
      shouldRefresh: false,
    });
    const settled = { pending: false, shouldRefresh: false };
    expect(resolveArchivedThreadLookup({ ...refreshed, found: true })).toEqual(settled);
    // Still missing after the refresh: the chat really is gone.
    expect(resolveArchivedThreadLookup(refreshed)).toEqual(settled);
    expect(resolveArchivedThreadLookup({ ...lookup, failed: true })).toEqual(settled);
    expect(resolveArchivedThreadLookup({ ...lookup, needed: false })).toEqual(settled);
    // Nothing loaded yet: wait for the first load instead of asking for another.
    expect(resolveArchivedThreadLookup({ ...lookup, loaded: false })).toEqual({
      pending: true,
      shouldRefresh: false,
    });
  });

  it("redirects deleted shell-only threads", () => {
    expect(
      resolveThreadRouteRenderState({
        bootstrapComplete: true,
        serverThreadShellExists: true,
        serverThreadDetailExists: false,
        serverThreadDetailDeleted: true,
        draftThreadExists: false,
      }),
    ).toBe("missing");
  });

  it("resolves agent route params with explicit or primary environment fallback", () => {
    const primaryEnvironmentId = EnvironmentId.make("env-primary");
    expect(
      resolveAgentRouteParams(
        { environmentId: "env-remote", agentId: "agent-1" },
        primaryEnvironmentId,
      ),
    ).toEqual({
      environmentId: EnvironmentId.make("env-remote"),
      agentId: "agent-1",
    });
    expect(resolveAgentRouteParams({ agentId: "agent-1" }, primaryEnvironmentId)).toEqual({
      environmentId: primaryEnvironmentId,
      agentId: "agent-1",
    });
    expect(resolveAgentRouteParams({ agentId: "agent-1" }, null)).toBeNull();
    expect(
      resolveAgentRouteParams({ environmentId: "env-remote" }, primaryEnvironmentId),
    ).toBeNull();
  });

  it("keeps artifact query syncing on the agent route when viewing an agent surface", () => {
    const routeThreadRef = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));

    expect(
      resolveArtifactRouteNavigation({
        agentSurfaces: true,
        agentId: "agent-1",
        routeThreadRef,
        artifactId: "artifact-42",
      }),
    ).toEqual({
      to: "/agents/$environmentId/$agentId",
      params: { environmentId: EnvironmentId.make("env-1"), agentId: "agent-1" },
      search: { artifact: "artifact-42" },
      replace: true,
    });

    expect(
      resolveArtifactRouteNavigation({
        agentSurfaces: true,
        agentId: "agent-1",
        routeThreadRef,
        artifactId: null,
      }),
    ).toEqual({
      to: "/agents/$environmentId/$agentId",
      params: { environmentId: EnvironmentId.make("env-1"), agentId: "agent-1" },
      search: {},
      replace: true,
    });

    expect(
      resolveArtifactRouteNavigation({
        agentSurfaces: true,
        agentId: null,
        routeThreadRef,
        artifactId: "artifact-42",
      }),
    ).toBeNull();

    expect(
      resolveArtifactRouteNavigation({
        agentSurfaces: false,
        agentId: null,
        routeThreadRef,
        artifactId: "artifact-42",
      }),
    ).toEqual({
      to: "/$environmentId/$threadId",
      params: { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("thread-1") },
      search: { artifact: "artifact-42" },
      replace: true,
    });
  });
});
