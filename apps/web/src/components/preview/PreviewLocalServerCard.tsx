import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts";
import { CircleStop } from "lucide-react";
import { useMemo } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { useThreadShell } from "~/state/entities";

import { BrowserMockup } from "./BrowserMockup";
import type { PreviewableServer } from "./useDiscoveredLocalServers";

interface Props {
  environmentId: EnvironmentId;
  server: PreviewableServer;
  onOpen: () => void;
  /** Present when the host can stop this server. */
  onStop?: (() => void) | undefined;
  stopping?: boolean;
}

export function PreviewLocalServerCard({
  environmentId,
  server,
  onOpen,
  onStop,
  stopping = false,
}: Props) {
  const title = localServerTitle(server);
  const context = describeContext(server, title);
  return (
    <div
      className="flex w-full items-center hover:bg-accent/40 data-[stopping]:opacity-60"
      data-stopping={stopping ? "" : undefined}
    >
      <button
        type="button"
        onClick={onOpen}
        title={server.command ?? undefined}
        className="flex min-w-0 flex-1 items-center gap-3 px-3 py-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <BrowserMockup className="size-7 shrink-0" />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm font-medium text-foreground">{title}</span>
          <span className="truncate text-xs text-muted-foreground">{context}</span>
          <StartedBy environmentId={environmentId} server={server} />
          {server.command ? (
            <span className="truncate font-mono text-caption leading-4 text-muted-foreground/70">
              {server.command}
            </span>
          ) : null}
        </div>
        {server.listening ? <ListeningDot /> : <DimDot />}
      </button>
      {onStop ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={onStop}
          disabled={stopping}
          aria-label={`Stop ${title} on port ${server.port}`}
          title="Stop this server"
          className="mr-2 max-sm:size-11 pointer-coarse:size-11 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
        >
          {stopping ? <Spinner className="size-4" /> : <CircleStop className="size-4" />}
        </Button>
      ) : null}
    </div>
  );
}

/** The chat whose agent or terminal started the server, when it still exists. */
function StartedBy({
  environmentId,
  server,
}: {
  environmentId: EnvironmentId;
  server: PreviewableServer;
}) {
  const threadId = server.startedByThreadId ?? server.terminal?.threadId ?? null;
  const ref = useMemo(
    () => (threadId ? scopeThreadRef(environmentId, threadId) : null),
    [environmentId, threadId],
  );
  const shell = useThreadShell(ref);
  if (!shell) return null;
  return (
    <span className="truncate text-xs text-muted-foreground">
      {server.startedByThreadId ? "Started by " : "Started in a terminal in "}
      <span className="text-foreground/80">{shell.title}</span>
    </span>
  );
}

/** The row's name: what the server is, falling back to its process name. */
export function localServerTitle(server: PreviewableServer): string {
  if (server.label) return server.label;
  if (server.processName) return server.processName;
  if (server.listening) return "Listening";
  if (server.source === "configured") return "Configured";
  return "Recently seen";
}

/** `localhost:5173 · my-app · node`, leaving out whatever the title already says. */
function describeContext(server: PreviewableServer, title: string): string {
  const parts = [`${server.host}:${server.port}`];
  if (server.project && server.project !== title) parts.push(server.project);
  if (server.processName && server.processName !== title) parts.push(server.processName);
  return parts.join(" · ");
}

function ListeningDot() {
  return (
    <span
      aria-label="Listening"
      className="relative inline-flex size-3 shrink-0 items-center justify-center"
    >
      <span aria-hidden className="absolute inset-0 rounded-full bg-success/25" />
      <span className="relative inline-flex size-2 rounded-full bg-success" />
    </span>
  );
}

function DimDot() {
  return (
    <span
      aria-label="Not currently listening"
      className="size-2 shrink-0 rounded-full bg-muted-foreground/40"
    />
  );
}
