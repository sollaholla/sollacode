import { createSharedBackendEnvironmentAtoms } from "@t3tools/client-runtime/state/shared-backend";

import { connectionAtomRuntime } from "../connection/runtime";

export const sharedBackendEnvironment = createSharedBackendEnvironmentAtoms(connectionAtomRuntime);
