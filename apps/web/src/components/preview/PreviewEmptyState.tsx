import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Globe, RadioTower } from "lucide-react";
import { useCallback, useMemo, useState } from "react";

import { confirmInApp } from "~/components/ui/appConfirm";
import { toastManager } from "~/components/ui/toast";
import { previewEnvironment } from "~/state/preview";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useAtomCommand } from "~/state/use-atom-command";

import { EmptyDescription, EmptyMedia, EmptyTitle } from "~/components/ui/empty";

import { PreviewLocalServerCard, localServerTitle } from "./PreviewLocalServerCard";
import { type PreviewableServer, useDiscoveredLocalServers } from "./useDiscoveredLocalServers";

const SHOW_BACKGROUND_PORTS_STORAGE_KEY = "solla:preview:show-background-ports";

interface Props {
  environmentId: EnvironmentId;
  configuredUrls?: ReadonlyArray<string> | undefined;
  recentlySeenUrls?: ReadonlyArray<string> | undefined;
  onOpenUrl: (url: string) => void;
}

export function PreviewEmptyState({
  environmentId,
  configuredUrls,
  recentlySeenUrls,
  onOpenUrl,
}: Props) {
  const servers = useDiscoveredLocalServers({
    environmentId,
    configuredUrls,
    recentlySeenUrls,
  });
  // Solla Code's own ports keep the app running, and the system's (AirPlay,
  // Handoff) belong to the computer. Neither is something to preview, so they
  // stay out of the list unless asked for.
  const [showBackgroundPorts, setShowBackgroundPorts] = useLocalStorage(
    SHOW_BACKGROUND_PORTS_STORAGE_KEY,
    false,
    Schema.Boolean,
  );
  const backgroundPortCount = useMemo(
    () => servers.filter((server) => server.kind !== undefined).length,
    [servers],
  );
  const visibleServers = useMemo(
    () => (showBackgroundPorts ? servers : servers.filter((server) => server.kind === undefined)),
    [servers, showBackgroundPorts],
  );
  const backgroundToggle =
    backgroundPortCount > 0 ? (
      <button
        type="button"
        onClick={() => setShowBackgroundPorts(!showBackgroundPorts)}
        className="relative inline-flex min-h-6 shrink-0 items-center rounded-sm text-xs text-muted-foreground underline-offset-2 pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {showBackgroundPorts
          ? "Hide system and Solla Code ports"
          : `Show system and Solla Code ports (${backgroundPortCount})`}
      </button>
    ) : null;
  const stopLocalServer = useAtomCommand(previewEnvironment.stopLocalServer, {
    reportFailure: false,
  });
  // Keyed by port and process, so a new server on the same port isn't shown as stopping.
  const [stopping, setStopping] = useState<ReadonlySet<string>>(() => new Set());

  const stopServer = useCallback(
    async (server: PreviewableServer) => {
      if (server.pid === null) return;
      const pid = server.pid;
      const title = localServerTitle(server);
      const confirmed = await confirmInApp(
        `Stop ${title} on port ${server.port}? Process ${pid} is asked to quit, and killed if it hasn't after a few seconds.`,
        { confirmLabel: "Stop server" },
      );
      if (!confirmed) return;
      const key = `${server.port}:${pid}`;
      setStopping((current) => new Set(current).add(key));
      const result = await stopLocalServer({
        environmentId,
        input: { port: server.port, pid },
      });
      setStopping((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: `Couldn't stop ${title}`,
          description: error instanceof Error ? error.message : "The host didn't stop it.",
        });
      }
    },
    [environmentId, stopLocalServer],
  );

  return (
    <div className="flex h-full min-h-0 overflow-y-auto px-5 py-8">
      <div className="m-auto flex w-full max-w-xl flex-col gap-8">
        {visibleServers.length === 0 ? (
          <div className="flex flex-col items-center gap-3 text-balance text-center">
            <EmptyMedia variant="icon" className="mb-1">
              <Globe className="size-4.5 text-muted-foreground" />
            </EmptyMedia>
            <EmptyTitle>No preview yet</EmptyTitle>
            <EmptyDescription>
              Type a URL above, or run a dev script. Listening localhost ports will show up here
              automatically.
            </EmptyDescription>
            {backgroundToggle}
          </div>
        ) : (
          <section className="flex flex-col gap-3">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <RadioTower className="size-4 shrink-0" />
              <h2 className="font-medium">Local servers</h2>
            </div>
            <div className="flex flex-col divide-y divide-border/60 overflow-hidden rounded-xl border border-border/70 bg-background">
              {visibleServers.map((server) => (
                <PreviewLocalServerCard
                  key={`${server.host}:${server.port}`}
                  environmentId={environmentId}
                  server={server}
                  onOpen={() => onOpenUrl(server.url)}
                  onStop={
                    server.listening && server.pid !== null && server.stoppable === true
                      ? () => void stopServer(server)
                      : undefined
                  }
                  stopping={server.pid !== null && stopping.has(`${server.port}:${server.pid}`)}
                />
              ))}
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 px-1 text-xs text-muted-foreground">
              <p>Select a listening port to open it in this browser tab, or stop it beside it.</p>
              {backgroundToggle}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
