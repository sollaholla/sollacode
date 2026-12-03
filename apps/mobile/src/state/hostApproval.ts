import { createHostApprovalEnvironmentAtoms } from "@t3tools/client-runtime/state/host-approval";

import { connectionAtomRuntime } from "../connection/runtime";

export const hostApprovalEnvironment = createHostApprovalEnvironmentAtoms(connectionAtomRuntime);
