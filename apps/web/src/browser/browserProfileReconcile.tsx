"use client";

import { useAtomValue } from "@effect/atom-react";
import { browserProfileOwnersKey } from "@t3tools/client-runtime/preview/browser-profile-owners";
import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import { type EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useEffect, useMemo, useRef } from "react";
import { create } from "zustand";

import { previewBridge } from "~/components/preview/previewBridge";
import { isDesktopOwnedConnectionTarget } from "~/connection/desktopLocal";
import { useEnvironments } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { orchestrationEnvironment } from "~/state/orchestration";
import { environmentShell } from "~/state/shell";

import { buildBrowserProfileInventory } from "./browserProfileInventory";

const useReadyStore = create<{
  readonly ready: ReadonlySet<string>;
  readonly markReady: (environmentId: string) => void;
}>((set) => ({
  ready: new Set(),
  markReady: (environmentId) =>
    set((state) =>
      state.ready.has(environmentId) ? state : { ready: new Set([...state.ready, environmentId]) },
    ),
}));

/** Environments whose browser guests may attach: their old folders have been folded. */
export function useBrowserProfilesReady(): ReadonlySet<string> {
  return useReadyStore((state) => state.ready);
}

/**
 * Tells the desktop what exists in one environment. The first report folds the
 * environment's old per-thread folders, and later ones let it retire the profile
 * of a project or agent that has gone. Archived threads count: an archived agent
 * can come back, and its logins should still be there.
 *
 * It reads only its own environment. Waiting for every saved computer re-sent the
 * same report each time an unreachable one retried its connection.
 */
function EnvironmentProfileReconciler(props: {
  readonly environmentId: EnvironmentId;
  readonly hostedEnvironmentIds: ReadonlyArray<EnvironmentId>;
}) {
  const { environmentId, hostedEnvironmentIds } = props;
  const shell = useAtomValue(environmentShell.stateValueAtom(environmentId));
  const snapshot = Option.getOrNull(shell.snapshot);
  const projects = snapshot?.projects;
  const threads = snapshot?.threads;
  // A cached list can miss a new project or agent, whose profile would be retired.
  const live = shell.status === "live";
  const archivedAtom = useMemo(
    () => orchestrationEnvironment.archivedShellSnapshot({ environmentId, input: {} }),
    [environmentId],
  );
  const archived = useEnvironmentQuery(archivedAtom);
  const archivedThreads = archived.data?.threads;
  const archivedFailed = archived.error !== null;
  const markReady = useReadyStore((state) => state.markReady);

  const inventory = useMemo(() => {
    if (!live || projects === undefined || threads === undefined) return null;
    if (archivedThreads === undefined && !archivedFailed) return null;
    return buildBrowserProfileInventory({
      environmentId,
      hostedEnvironmentIds,
      projectIds: projects.map((project) => project.id),
      threads: [...threads, ...(archivedThreads ?? [])],
      isAgentsProject: isAgentsProjectId,
      // Without the archived list, a live project or agent could look deleted.
      complete: !archivedFailed,
    });
  }, [
    archivedFailed,
    archivedThreads,
    environmentId,
    hostedEnvironmentIds,
    live,
    projects,
    threads,
  ]);
  // Thread lists change constantly; only the set of owners matters after the fold.
  const ownersKey = inventory ? browserProfileOwnersKey(inventory) : null;
  const reportedOwnersKey = useRef<string | null>(null);
  // The archived list could not be read: guests still have to attach, and an
  // unfolded project just starts signed out until the next launch.
  const attachWithoutReport = archivedFailed && snapshot !== null;

  useEffect(() => {
    if (ownersKey === null || inventory === null) {
      if (attachWithoutReport) markReady(environmentId);
      return;
    }
    // A reconnect clears the key and brings the same one back.
    if (reportedOwnersKey.current === ownersKey) return;
    const bridge = previewBridge;
    if (!bridge) {
      markReady(environmentId);
      return;
    }
    reportedOwnersKey.current = ownersKey;
    // Not cancelled when the effect re-runs: the re-run skips this same report, so
    // this call is the only one left to let the environment's guests attach.
    void bridge
      .reconcileBrowserProfiles(inventory)
      .catch((error: unknown) => {
        if (reportedOwnersKey.current === ownersKey) reportedOwnersKey.current = null;
        console.error("Could not reconcile browser profiles.", error);
      })
      .finally(() => markReady(environmentId));
    // `inventory` is read for its value at the moment the owners last changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attachWithoutReport, environmentId, markReady, ownersKey]);

  return null;
}

export function BrowserProfileReconcilers() {
  const { environments } = useEnvironments();
  const hosted = useMemo(
    () =>
      environments
        .filter((environment) => isDesktopOwnedConnectionTarget(environment.entry.target))
        .map((environment) => environment.environmentId),
    [environments],
  );
  return (
    <>
      {hosted.map((environmentId) => (
        <EnvironmentProfileReconciler
          key={environmentId}
          environmentId={environmentId}
          hostedEnvironmentIds={hosted}
        />
      ))}
    </>
  );
}
