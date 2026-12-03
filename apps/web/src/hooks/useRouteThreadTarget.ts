import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts";
import { useParams } from "@tanstack/react-router";
import { Atom } from "effect/unstable/reactivity";
import { useMemo } from "react";

import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { useEnvironmentQuery } from "../state/query";
import { vmAgentEnvironment } from "../state/vmAgents";
import {
  resolveAgentRouteParams,
  resolveThreadRouteTarget,
  type ThreadRouteTarget,
} from "../threadRoutes";

const NULL_ENVIRONMENT_ID_ATOM = Atom.make<EnvironmentId | null>(null);

/**
 * Resolves the active thread target across canonical thread routes, draft
 * routes, and agent workspace routes (`/agents/$environmentId/$agentId`).
 */
export function useRouteThreadTarget(): ThreadRouteTarget | null {
  const routeParams = useParams({
    strict: false,
    structuralSharing: true,
    select: (params) => ({
      environmentId: params.environmentId,
      threadId: params.threadId,
      draftId: params.draftId,
      agentId: params.agentId,
    }),
  });
  const directTarget = resolveThreadRouteTarget(routeParams);
  const needsPrimaryEnvironmentId =
    directTarget === null && Boolean(routeParams.agentId) && !routeParams.environmentId;
  const primaryEnvironmentId = useAtomValue(
    needsPrimaryEnvironmentId ? primaryEnvironmentIdAtom : NULL_ENVIRONMENT_ID_ATOM,
  );
  const agentRoute =
    directTarget === null ? resolveAgentRouteParams(routeParams, primaryEnvironmentId) : null;
  const agentEnvironmentId = agentRoute?.environmentId ?? null;
  const agentsQuery = useEnvironmentQuery(
    useMemo(
      () =>
        agentEnvironmentId === null
          ? null
          : vmAgentEnvironment.agents({ environmentId: agentEnvironmentId, input: {} }),
      [agentEnvironmentId],
    ),
  );
  const resolvedKind = directTarget?.kind ?? (agentRoute !== null ? "server" : null);
  const resolvedEnvironmentId =
    directTarget?.kind === "server"
      ? directTarget.threadRef.environmentId
      : (agentRoute?.environmentId ?? null);
  const resolvedThreadId =
    directTarget?.kind === "server"
      ? directTarget.threadRef.threadId
      : agentRoute !== null && agentsQuery.data?.type === "snapshot"
        ? (agentsQuery.data.agents.find((candidate) => candidate.vmAgentId === agentRoute.agentId)
            ?.threadId ?? null)
        : null;
  const resolvedDraftId = directTarget?.kind === "draft" ? directTarget.draftId : null;

  return useMemo<ThreadRouteTarget | null>(() => {
    if (resolvedKind === "draft" && resolvedDraftId !== null) {
      return { kind: "draft", draftId: resolvedDraftId };
    }
    if (resolvedKind === "server" && resolvedEnvironmentId !== null && resolvedThreadId !== null) {
      return {
        kind: "server",
        threadRef: scopeThreadRef(resolvedEnvironmentId, resolvedThreadId),
      };
    }
    return null;
  }, [resolvedDraftId, resolvedEnvironmentId, resolvedKind, resolvedThreadId]);
}
