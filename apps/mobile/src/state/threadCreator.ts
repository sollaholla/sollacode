import { useAtomValue } from "@effect/atom-react";
import { createClientThreadCreatorLabelBinding } from "@t3tools/client-runtime/state/client-bindings";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

import { environmentThreadShells } from "./threads";
import { vmAgentEnvironment } from "./vmAgents";

const threadCreatorLabelBinding = createClientThreadCreatorLabelBinding({
  labelPrefix: "mobile",
  threadShellAtom: environmentThreadShells.threadShellAtom,
  agents: vmAgentEnvironment.agents,
});

/** "Created by …" for a thread another chat opened, or null for one the person started. */
export function useThreadCreatorLabel(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "createdByThreadId">,
): string | null {
  return useAtomValue(threadCreatorLabelBinding.selectLabelAtom(thread));
}
