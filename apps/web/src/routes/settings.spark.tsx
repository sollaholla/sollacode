import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

export const Route = createFileRoute("/settings/spark")({
  component: lazyRouteComponent(
    () => import("../components/settings/SparkSettingsPanel"),
    "SparkSettingsPanel",
  ),
});
