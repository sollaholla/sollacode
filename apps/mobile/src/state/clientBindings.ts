import { createClientEnvironmentBindings } from "@t3tools/client-runtime/state/client-bindings";

import { connectionAtomRuntime } from "../connection/runtime";

export const clientEnvironmentBindings = createClientEnvironmentBindings(connectionAtomRuntime);
