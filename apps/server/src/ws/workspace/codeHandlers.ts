import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { CodeIdeError, WS_METHODS } from "@t3tools/contracts";

import * as CodeDebugService from "../../code/CodeDebugService.ts";
import * as CodeGitService from "../../code/CodeGitService.ts";
import * as CodeLspService from "../../code/CodeLspService.ts";
import { type WorkspaceWsHandlers, type WsRpcSessionContext } from "../shared.ts";
import { type WorkspaceAuthorizer } from "../workspaceAuthorization.ts";

type CodeWorkspaceHandlers = Pick<
  WorkspaceWsHandlers,
  | typeof WS_METHODS.codeGitBlame
  | typeof WS_METHODS.codeGitFileHistory
  | typeof WS_METHODS.codeGitRevisionDiff
  | typeof WS_METHODS.codeGitWorkingDiffMarkers
  | typeof WS_METHODS.codeLspStatus
  | typeof WS_METHODS.codeLspSyncDocument
  | typeof WS_METHODS.codeLspComplete
  | typeof WS_METHODS.codeLspHover
  | typeof WS_METHODS.codeLspDefinition
  | typeof WS_METHODS.codeDebugDetectConfigs
  | typeof WS_METHODS.codeDebugStart
  | typeof WS_METHODS.codeDebugControl
  | typeof WS_METHODS.codeDebugSetBreakpoints
  | typeof WS_METHODS.codeDebugEvaluate
  | typeof WS_METHODS.codeDebugGetState
>;

export const makeCodeWorkspaceHandlers = (
  ctx: WsRpcSessionContext,
  workspaceAuth: WorkspaceAuthorizer,
) =>
  Effect.gen(function* () {
    const { observeRpcEffect } = ctx;
    const { verifyAuthorizedWorkspaceCwd } = workspaceAuth;
    const path = yield* Path.Path;
    const codeGitService = yield* CodeGitService.CodeGitService;
    const codeLspService = yield* CodeLspService.CodeLspService;
    const codeDebugService = yield* CodeDebugService.CodeDebugService;

    const requireCodeWorkspace = (operation: string, cwd: string) =>
      Effect.gen(function* () {
        const check = yield* verifyAuthorizedWorkspaceCwd(cwd);
        if (!check.authorized) {
          return yield* new CodeIdeError({
            operation,
            detail: "Workspace directory is not authorized.",
          });
        }
      });

    const handlers: CodeWorkspaceHandlers = {
      [WS_METHODS.codeGitBlame]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeGitBlame,
          requireCodeWorkspace("gitBlame", input.cwd).pipe(
            Effect.andThen(codeGitService.blameFile(input)),
          ),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeGitFileHistory]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeGitFileHistory,
          requireCodeWorkspace("gitFileHistory", input.cwd).pipe(
            Effect.andThen(codeGitService.fileHistory(input)),
          ),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeGitRevisionDiff]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeGitRevisionDiff,
          requireCodeWorkspace("gitRevisionDiff", input.cwd).pipe(
            Effect.andThen(codeGitService.revisionDiff(input)),
          ),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeGitWorkingDiffMarkers]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeGitWorkingDiffMarkers,
          requireCodeWorkspace("gitWorkingDiffMarkers", input.cwd).pipe(
            Effect.andThen(codeGitService.workingDiffMarkers(input)),
          ),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeLspStatus]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeLspStatus,
          requireCodeWorkspace("lspStatus", input.cwd).pipe(
            Effect.andThen(codeLspService.status(input)),
          ),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeLspSyncDocument]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeLspSyncDocument,
          requireCodeWorkspace("lspSyncDocument", input.cwd).pipe(
            Effect.andThen(codeLspService.syncDocument(input)),
          ),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeLspComplete]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeLspComplete,
          requireCodeWorkspace("lspComplete", input.cwd).pipe(
            Effect.andThen(codeLspService.complete(input)),
          ),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeLspHover]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeLspHover,
          requireCodeWorkspace("lspHover", input.cwd).pipe(
            Effect.andThen(codeLspService.hover(input)),
          ),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeLspDefinition]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeLspDefinition,
          requireCodeWorkspace("lspDefinition", input.cwd).pipe(
            Effect.andThen(codeLspService.definition(input)),
          ),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeDebugDetectConfigs]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeDebugDetectConfigs,
          requireCodeWorkspace("debugDetectConfigs", input.cwd).pipe(
            Effect.andThen(codeDebugService.detectConfigs(input)),
          ),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeDebugStart]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeDebugStart,
          requireCodeWorkspace("debugStart", input.cwd).pipe(
            Effect.andThen(
              input.program
                ? requireCodeWorkspace("debugStart", path.resolve(input.cwd, input.program))
                : Effect.void,
            ),
            Effect.andThen(codeDebugService.start(input)),
          ),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeDebugControl]: (input) =>
        observeRpcEffect(WS_METHODS.codeDebugControl, codeDebugService.control(input), {
          "rpc.aggregate": "code",
        }),
      [WS_METHODS.codeDebugSetBreakpoints]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeDebugSetBreakpoints,
          codeDebugService.setBreakpoints(input),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeDebugEvaluate]: (input) =>
        observeRpcEffect(WS_METHODS.codeDebugEvaluate, codeDebugService.evaluate(input), {
          "rpc.aggregate": "code",
        }),
      [WS_METHODS.codeDebugGetState]: (input) =>
        observeRpcEffect(WS_METHODS.codeDebugGetState, codeDebugService.getState(input), {
          "rpc.aggregate": "code",
        }),
    };
    return handlers;
  });
