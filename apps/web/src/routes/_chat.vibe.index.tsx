import { createFileRoute } from "@tanstack/react-router";

import { VibeOverviewPage } from "../components/vibe/VibeOverviewPage";

export const Route = createFileRoute("/_chat/vibe/")({
  component: VibeOverviewPage,
});
