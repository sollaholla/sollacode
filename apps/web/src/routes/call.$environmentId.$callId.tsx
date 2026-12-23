import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

/**
 * One agent call: where call notifications land. Full screen, outside the chat
 * layout like the orchestrator's routes.
 */
export const Route = createFileRoute("/call/$environmentId/$callId")({
  component: lazyRouteComponent(
    () => import("../components/agentCall/AgentCallRoute"),
    "AgentCallRoute",
  ),
});
