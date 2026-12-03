import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { DiscoveredLocalServer, ScopedThreadRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useCallback } from "react";

import { confirmInApp } from "../components/ui/appConfirm";
import { toastManager } from "../components/ui/toast";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { previewEnvironment } from "../state/preview";
import { useAtomCommand } from "../state/use-atom-command";

/** Servers a chat's agent or terminal started that are listening now and can be stopped. */
export function threadServersToOffer(
  servers: ReadonlyArray<DiscoveredLocalServer>,
  threadId: string,
): ReadonlyArray<DiscoveredLocalServer & { readonly pid: number }> {
  return servers.filter(
    (server): server is DiscoveredLocalServer & { readonly pid: number } =>
      server.pid !== null &&
      server.stoppable === true &&
      (server.startedByThreadId === threadId || server.terminal?.threadId === threadId),
  );
}

/**
 * After a chat is archived, asks whether to stop the servers it left
 * running. Archiving doesn't stop them on its own: a dev server is often
 * still in use after the conversation about it is done.
 */
export function useOfferToStopThreadServers(): (threadRef: ScopedThreadRef) => Promise<void> {
  const stopLocalServer = useAtomCommand(previewEnvironment.stopLocalServer, {
    reportFailure: false,
  });
  return useCallback(
    async (threadRef: ScopedThreadRef) => {
      // The list is live while the sidebar shows; with nobody watching it
      // reads empty and nothing is asked.
      const result = appAtomRegistry.get(
        previewEnvironment.discoveredServers({ environmentId: threadRef.environmentId, input: {} }),
      );
      const listed = Option.getOrNull(AsyncResult.value(result))?.servers ?? [];
      const servers = threadServersToOffer(listed, threadRef.threadId);
      if (servers.length === 0) return;
      const names = servers
        .map((server) => `${server.label ?? server.processName ?? "a server"} on ${server.port}`)
        .join(", ");
      const one = servers.length === 1;
      const confirmed = await confirmInApp(
        `This chat started ${one ? "a server that is" : `${servers.length} servers that are`} still running: ${names}. Stop ${one ? "it" : "them"}?`,
        { confirmLabel: one ? "Stop server" : "Stop servers", cancelLabel: "Leave running" },
      );
      if (!confirmed) return;
      for (const server of servers) {
        const stopped = await stopLocalServer({
          environmentId: threadRef.environmentId,
          input: { port: server.port, pid: server.pid },
        });
        if (stopped._tag === "Failure" && !isAtomCommandInterrupted(stopped)) {
          const error = squashAtomCommandFailure(stopped);
          toastManager.add({
            type: "error",
            title: `Couldn't stop ${server.label ?? "the server"} on ${server.port}`,
            description: error instanceof Error ? error.message : "The host didn't stop it.",
          });
        }
      }
    },
    [stopLocalServer],
  );
}
