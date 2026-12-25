import { useAtomValue } from "@effect/atom-react";
import type { SupervisorConnectionState } from "@t3tools/client-runtime/connection";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import { useEffect } from "react";

import { environmentCatalog } from "~/connection/catalog";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { primaryConnectionReport } from "./DesktopPrimaryConnectionReporter.logic";

const reportAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const environmentId = get(primaryEnvironmentIdAtom);
  const connection: SupervisorConnectionState | null =
    environmentId === null
      ? null
      : Option.getOrNull(AsyncResult.value(get(environmentCatalog.stateAtom(environmentId))));
  return primaryConnectionReport({
    catalogReady: catalog.isReady,
    hasPrimary: environmentId !== null,
    connection,
  });
}).pipe(Atom.withLabel("web-primary-connection-report"));

/**
 * Tells the desktop app how this page's connection to its own server is doing.
 * The app reloads a page that stays dead after the server restarts, and only
 * the page can say that it is alive and connected.
 */
export function DesktopPrimaryConnectionReporter() {
  const report = useAtomValue(reportAtom);
  // `generation` is part of the key, so every new connection is reported even
  // when the drop before it was too short to render.
  const { phase, generation } = report;
  useEffect(() => {
    void window.desktopBridge?.reportPrimaryConnection?.(phase).catch(() => undefined);
  }, [phase, generation]);
  return null;
}
