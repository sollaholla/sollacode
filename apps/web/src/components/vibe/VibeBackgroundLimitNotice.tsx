import { useAtomValue } from "@effect/atom-react";
import { vibeBackgroundLimitPressure } from "@t3tools/client-runtime/state/vibe-background-limit";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { AlertTriangleIcon } from "lucide-react";
import { useMemo } from "react";

import { useProjects } from "../../state/entities";
import { useEnvironment, usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { vibeEnvironment } from "../../state/vibe";
import { cn } from "../../lib/utils";
import { BACKGROUND_TURNS_PER_PROVIDER_ANCHOR } from "../settings/settingsSearchIndex";

/**
 * Warns in a board's settings that this computer's boards can together fill
 * every automatic turn one provider runs. Renders nothing below that. It reads
 * all boards itself, so the board page does not redraw when another one moves.
 */
export function VibeBackgroundLimitNotice({
  environmentId,
  className,
}: {
  readonly environmentId: EnvironmentId;
  readonly className?: string;
}) {
  const overviewAtom = useMemo(
    () => vibeEnvironment.overview({ environmentId, input: {} }),
    [environmentId],
  );
  const overview = Option.getOrNull(AsyncResult.value(useAtomValue(overviewAtom)));
  const limit = useAtomValue(serverEnvironment.settingsValueAtom(environmentId))
    ?.backgroundTurnLimits.perProvider;
  const projects = useProjects();
  // Settings edits this window's own computer only.
  const isPrimary = usePrimaryEnvironmentId() === environmentId;
  const hostLabel = useEnvironment(environmentId)?.label;

  const pressure = useMemo(() => {
    if (overview === null || limit === undefined) return null;
    const projectTitles = new Map<ProjectId, string>();
    for (const project of projects) {
      if (project.environmentId === environmentId) projectTitles.set(project.id, project.title);
    }
    return vibeBackgroundLimitPressure({ boards: overview.boards, projectTitles, limit });
  }, [environmentId, limit, overview, projects]);
  if (pressure === null) return null;

  return (
    <div
      role="status"
      data-slot="vibe-background-limit-notice"
      className={cn(
        "flex min-w-0 items-start gap-1.5 rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-caption leading-relaxed text-amber-800 dark:text-amber-300",
        className,
      )}
    >
      <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <p className="min-w-0 wrap-anywhere">
        Boards on {isPrimary ? "this computer" : (hostLabel ?? "this board’s computer")} can run{" "}
        {pressure.agents} {pressure.agents === 1 ? "agent" : "agents"} at once, and the limit is{" "}
        {pressure.limit} automatic {pressure.limit === 1 ? "turn" : "turns"} per provider. Scheduled
        tasks may be unable to start while these boards’ chats continue on their own:{" "}
        {pressure.boards.map(({ title, agents }) => `${title} (${agents})`).join(", ")}.
        {isPrimary ? (
          <>
            {" "}
            <Link
              to="/settings/general"
              hash={BACKGROUND_TURNS_PER_PROVIDER_ANCHOR}
              className="rounded-sm font-medium underline underline-offset-2 hover:no-underline focus-visible:outline-2 focus-visible:outline-ring"
            >
              Change the limit
            </Link>
          </>
        ) : null}
      </p>
    </div>
  );
}
