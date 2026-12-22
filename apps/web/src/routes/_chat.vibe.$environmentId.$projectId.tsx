import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useCallback } from "react";

import { parseVibeBoardSearch } from "../components/vibe/vibeBoardAction";
import { VibeBoardPage } from "../components/vibe/VibeBoardPage";

export const Route = createFileRoute("/_chat/vibe/$environmentId/$projectId")({
  validateSearch: parseVibeBoardSearch,
  component: VibeBoardRouteComponent,
});

function VibeBoardRouteComponent() {
  const { environmentId, projectId } = Route.useParams();
  const { action } = Route.useSearch();
  const navigate = useNavigate();
  // Replaces the entry, so Back and a reload do not open the panel again.
  const clearAction = useCallback(() => {
    void navigate({
      to: "/vibe/$environmentId/$projectId",
      params: { environmentId, projectId },
      search: {},
      replace: true,
    });
  }, [environmentId, navigate, projectId]);
  return (
    <VibeBoardPage
      key={JSON.stringify([environmentId, projectId])}
      environmentId={EnvironmentId.make(environmentId)}
      projectId={ProjectId.make(projectId)}
      requestedAction={action}
      onActionConsumed={clearAction}
    />
  );
}
