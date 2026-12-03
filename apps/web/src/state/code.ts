import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";

export const codeIdeRpc = {
  gitBlame: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:code:git-blame",
    tag: WS_METHODS.codeGitBlame,
    staleTimeMs: 10_000,
    idleTtlMs: 60_000,
  }),
  gitFileHistory: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:code:git-file-history",
    tag: WS_METHODS.codeGitFileHistory,
    staleTimeMs: 15_000,
    idleTtlMs: 60_000,
  }),
  gitRevisionDiff: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:code:git-revision-diff",
    tag: WS_METHODS.codeGitRevisionDiff,
    staleTimeMs: 30_000,
    idleTtlMs: 60_000,
  }),
  gitWorkingDiffMarkers: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:code:git-working-diff-markers",
    tag: WS_METHODS.codeGitWorkingDiffMarkers,
    staleTimeMs: 5_000,
    idleTtlMs: 60_000,
  }),
  lspStatus: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:code:lsp-status",
    tag: WS_METHODS.codeLspStatus,
    staleTimeMs: 30_000,
    idleTtlMs: 120_000,
  }),
  lspSyncDocument: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:code:lsp-sync-document",
    tag: WS_METHODS.codeLspSyncDocument,
  }),
  lspComplete: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:code:lsp-complete",
    tag: WS_METHODS.codeLspComplete,
  }),
  lspHover: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:code:lsp-hover",
    tag: WS_METHODS.codeLspHover,
  }),
  lspDefinition: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:code:lsp-definition",
    tag: WS_METHODS.codeLspDefinition,
  }),
  debugDetectConfigs: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "environment-data:code:debug-detect-configs",
    tag: WS_METHODS.codeDebugDetectConfigs,
    staleTimeMs: 15_000,
    idleTtlMs: 60_000,
  }),
  debugStart: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:code:debug-start",
    tag: WS_METHODS.codeDebugStart,
  }),
  debugControl: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:code:debug-control",
    tag: WS_METHODS.codeDebugControl,
  }),
  debugSetBreakpoints: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:code:debug-set-breakpoints",
    tag: WS_METHODS.codeDebugSetBreakpoints,
  }),
  debugEvaluate: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:code:debug-evaluate",
    tag: WS_METHODS.codeDebugEvaluate,
  }),
  debugGetState: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:code:debug-get-state",
    tag: WS_METHODS.codeDebugGetState,
  }),
};
