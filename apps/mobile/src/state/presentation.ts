import { useAtomValue } from "@effect/atom-react";
import { createClientPresentationBindings } from "@t3tools/client-runtime/state/client-bindings";
import type { EnvironmentId } from "@t3tools/contracts";

import { environmentCatalog } from "../connection/catalog";
import { serverEnvironment } from "./server";

const presentationBindings = createClientPresentationBindings({
  labelPrefix: "mobile",
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  stateAtom: environmentCatalog.stateAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

export const environmentPresentations = presentationBindings.environmentPresentations;

export function useEnvironmentPresentation(environmentId: EnvironmentId | null) {
  return {
    isReady: useAtomValue(presentationBindings.isReadyAtom),
    presentation: useAtomValue(presentationBindings.selectPresentationAtom(environmentId)),
  };
}
