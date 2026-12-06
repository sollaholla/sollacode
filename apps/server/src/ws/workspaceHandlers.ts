import * as Effect from "effect/Effect";
import { type OrchestrationCommand, OrchestrationDispatchCommandError } from "@t3tools/contracts";

import { type WorkspaceWsHandlers, type WsRpcSessionContext } from "./shared.ts";
import { makeWorkspaceAuthorizer } from "./workspaceAuthorization.ts";
import { makeArtifactWorkspaceHandlers } from "./workspace/artifactHandlers.ts";
import { makeAssetWorkspaceHandlers } from "./workspace/assetHandlers.ts";
import { makeCodeWorkspaceHandlers } from "./workspace/codeHandlers.ts";
import { makeProjectFilesystemWorkspaceHandlers } from "./workspace/projectFilesystemHandlers.ts";
import { makeTerminalWorkspaceHandlers } from "./workspace/terminalHandlers.ts";
import { makeVcsWorkspaceHandlers } from "./workspace/vcsHandlers.ts";

export const makeWorkspaceRpcHandlers = (
  ctx: WsRpcSessionContext,
  deps: {
    readonly dispatchNormalizedCommand: (
      command: OrchestrationCommand,
    ) => Effect.Effect<{ readonly sequence: number }, OrchestrationDispatchCommandError>;
  },
) =>
  Effect.gen(function* () {
    const workspaceAuth = yield* makeWorkspaceAuthorizer;
    const vcsHandlers = yield* makeVcsWorkspaceHandlers(ctx, workspaceAuth);
    const projectFilesystemHandlers = yield* makeProjectFilesystemWorkspaceHandlers(
      ctx,
      workspaceAuth,
      deps,
    );
    const codeHandlers = yield* makeCodeWorkspaceHandlers(ctx, workspaceAuth);
    const assetHandlers = yield* makeAssetWorkspaceHandlers(ctx, workspaceAuth);
    const artifactHandlers = yield* makeArtifactWorkspaceHandlers(ctx, deps);
    const terminalHandlers = yield* makeTerminalWorkspaceHandlers(ctx);

    const handlers: WorkspaceWsHandlers = {
      ...vcsHandlers,
      ...projectFilesystemHandlers,
      ...codeHandlers,
      ...assetHandlers,
      ...artifactHandlers,
      ...terminalHandlers,
    };
    return handlers;
  });
