import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

export const Route = createFileRoute("/settings/messages")({
  component: lazyRouteComponent(
    () => import("../components/settings/MessagesSettingsPanel"),
    "MessagesSettingsPanel",
  ),
});
