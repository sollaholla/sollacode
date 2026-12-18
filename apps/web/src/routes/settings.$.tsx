import { createFileRoute, Link, redirect } from "@tanstack/react-router";

import { Button } from "../components/ui/button";

export function SettingsNotFound() {
  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <div className="flex max-w-sm flex-col items-center gap-3 text-center">
        <h1 className="text-base font-semibold text-foreground">Settings section not found</h1>
        <p className="text-sm text-muted-foreground">
          This settings page doesn&apos;t exist or may have moved.
        </p>
        <Button
          render={<Link to="/settings/general" />}
          size="sm"
          className="max-md:min-h-11 pointer-coarse:min-h-11"
        >
          Go to General settings
        </Button>
      </div>
    </div>
  );
}

/**
 * Catches unknown `/settings/*` URLs so they stay inside the Settings layout
 * instead of falling through to the `/$environmentId/$threadId` chat route.
 * Aliases `/settings/accounts` to `/settings/credentials` so bookmarks match
 * the visible Accounts navigation label while keeping its confirmation gate.
 */
export const Route = createFileRoute("/settings/$")({
  beforeLoad: ({ params }) => {
    const slug = (params._splat ?? "").replace(/^\/+|\/+$/gu, "").toLowerCase();
    if (slug === "accounts") {
      throw redirect({ to: "/settings/credentials", replace: true });
    }
  },
  component: SettingsNotFound,
});
