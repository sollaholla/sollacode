import { WS_METHODS } from "@t3tools/contracts";
import { Atom } from "effect/unstable/reactivity";

import { createEnvironmentRpcCommand } from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";

export function isExecutableInspectionUnavailable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : error;
  return message === `Unknown request tag: ${WS_METHODS.shellInspectExecutable}`;
}

export function isExecutableInspectionWorkspaceRestricted(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return error === "Executable inspection is restricted to authorized workspaces.";
  }
  const candidate = error as { readonly _tag?: unknown; readonly message?: unknown };
  return (
    candidate._tag === "EnvironmentAuthorizationError" &&
    candidate.message === "Executable inspection is restricted to authorized workspaces."
  );
}

export function createShellEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    inspectExecutable: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:shell:inspect-executable",
      tag: WS_METHODS.shellInspectExecutable,
    }),
    runExecutable: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:shell:run-executable",
      tag: WS_METHODS.shellRunExecutable,
    }),
    openInEditor: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:shell:open-in-editor",
      tag: WS_METHODS.shellOpenInEditor,
    }),
  };
}
