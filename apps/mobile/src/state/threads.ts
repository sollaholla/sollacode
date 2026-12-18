import { useAtomValue } from "@effect/atom-react";
import {
  createClientThreadBindings,
  readEnvironmentThreadState,
} from "@t3tools/client-runtime/state/client-bindings";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentSnapshotAtom } from "./shell";

const clientThreadBindings = createClientThreadBindings({
  labelPrefix: "mobile",
  runtime: connectionAtomRuntime,
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  snapshotAtom: environmentSnapshotAtom,
});

export const {
  threadEnvironment,
  loadThreadHistory,
  loadThreadActivityContent,
  environmentThreads,
  environmentThreadDetails,
  environmentThreadShells,
} = clientThreadBindings;

export function useEnvironmentThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): EnvironmentThreadState {
  return readEnvironmentThreadState(
    useAtomValue(clientThreadBindings.selectThreadStateAtom(environmentId, threadId)),
  );
}
