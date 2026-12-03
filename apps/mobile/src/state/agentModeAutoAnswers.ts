import { createAgentModeAutoAnswerEnvironmentAtoms } from "@t3tools/client-runtime/state/agent-mode-auto-answers";

import { connectionAtomRuntime } from "../connection/runtime";

export const agentModeAutoAnswerEnvironment =
  createAgentModeAutoAnswerEnvironmentAtoms(connectionAtomRuntime);
