import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { VibeBoardPage } from "../components/vibe/VibeBoardPage";

export const Route = createFileRoute("/_chat/vibe/$environmentId/$projectId")({
  component: VibeBoardRouteComponent,
});

function VibeBoardRouteComponent() {
  const { environmentId, projectId } = Route.useParams();
  return (
    <VibeBoardPage
      key={JSON.stringify([environmentId, projectId])}
      environmentId={EnvironmentId.make(environmentId)}
      projectId={ProjectId.make(projectId)}
    />
  );
}
