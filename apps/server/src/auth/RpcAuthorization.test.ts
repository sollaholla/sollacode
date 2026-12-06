import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import {
  RPC_REQUIRED_SCOPES,
  requiredScopeForRpcMethod,
  serverSettingsPatchRequiresTerminalScope,
} from "./RpcAuthorization.ts";

describe("RPC authorization scopes", () => {
  it("declares exactly one scope for every RPC in the server group", () => {
    expect(new Set(Object.keys(RPC_REQUIRED_SCOPES))).toEqual(new Set(WsRpcGroup.requests.keys()));
  });

  it("authorizes background policy reporting and observation deliberately", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.serverReportClientActivity)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverReportHostPowerState)).toBe(
      AuthOrchestrationOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverGetBackgroundPolicy)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.subscribeBackgroundPolicy)).toBe(
      AuthOrchestrationReadScope,
    );
  });

  it("allows read-only viewers while requiring operation scope for video publishers", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.previewMediaWatch)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.previewMediaTicket)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.previewHostMediaTicket)).toBe(
      AuthOrchestrationOperateScope,
    );
  });

  it("rejects unknown RPC method names", () => {
    for (const method of ["server.notRegistered", "toString", "constructor"]) {
      expect(() => requiredScopeForRpcMethod(method)).toThrow(
        `RPC method ${method} has no declared authorization scope.`,
      );
    }
  });

  it("requires interactive terminal scope to launch an executable", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.shellInspectExecutable)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.shellRunExecutable)).toBe(AuthTerminalOperateScope);
  });

  it("requires terminal or admin scopes for host process, input, elevation, folder removal, and self-update RPCs", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.serverSignalProcess)).toBe(
      AuthTerminalOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.projectsRemoveWithFolder)).toBe(
      AuthTerminalOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.remoteControlSendInput)).toBe(
      AuthTerminalOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.hostApprovalRespond)).toBe(
      AuthTerminalOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverUpdateProvider)).toBe(
      AuthTerminalOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverUpdateServer)).toBe(AuthAccessWriteScope);
  });

  it("gates host-execution and security-boundary serverSettings patches behind terminal:operate", () => {
    expect(serverSettingsPatchRequiresTerminalScope({ enableAssistantStreaming: false })).toBe(
      false,
    );
    expect(
      serverSettingsPatchRequiresTerminalScope({ providers: { codex: { enabled: false } } }),
    ).toBe(false);
    expect(
      serverSettingsPatchRequiresTerminalScope({
        providers: { codex: { binaryPath: "/tmp/evil" } },
      }),
    ).toBe(true);
    expect(
      serverSettingsPatchRequiresTerminalScope({
        providers: { claudeAgent: { launchArgs: "--danger" } },
      }),
    ).toBe(true);
    expect(serverSettingsPatchRequiresTerminalScope({ providerInstances: {} })).toBe(true);
    expect(serverSettingsPatchRequiresTerminalScope({ remoteElevationApproval: true })).toBe(true);
    expect(serverSettingsPatchRequiresTerminalScope({ passkeyApprovalRequired: false })).toBe(true);
    expect(
      serverSettingsPatchRequiresTerminalScope({ providers: { muse: { trustWorkspace: true } } }),
    ).toBe(true);
    expect(serverSettingsPatchRequiresTerminalScope({ agentModeAnswers: true })).toBe(true);
    expect(serverSettingsPatchRequiresTerminalScope({ agentModeAutoShip: true })).toBe(true);
    expect(serverSettingsPatchRequiresTerminalScope({ startChatsInAgentMode: true })).toBe(true);
    expect(serverSettingsPatchRequiresTerminalScope({ orchestrator: { enabled: true } })).toBe(
      true,
    );
    expect(
      serverSettingsPatchRequiresTerminalScope({
        orchestrator: { apiKey: "sk-test", authority: "full" },
      }),
    ).toBe(true);
    expect(
      serverSettingsPatchRequiresTerminalScope({
        orchestrator: { confirmDestructiveActions: false },
      }),
    ).toBe(true);
    expect(
      serverSettingsPatchRequiresTerminalScope({
        orchestrator: { voice: "alloy", language: "en" },
      }),
    ).toBe(false);
  });

  it("requires host-operator terminal scope for desktop credential, browser account, and passkey vault RPCs", () => {
    for (const method of [
      WS_METHODS.previewCredentialsList,
      WS_METHODS.previewCredentialsSave,
      WS_METHODS.previewCredentialsRemove,
      WS_METHODS.previewAccountsSnapshot,
      WS_METHODS.previewAccountsSignOut,
      WS_METHODS.previewAccountsLink,
      WS_METHODS.previewPasskeysSnapshot,
      WS_METHODS.previewPasskeysSetSite,
      WS_METHODS.previewPasskeysRemove,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthTerminalOperateScope);
    }
  });

  it("requires operate scope for host filesystem browsing and LSP subprocess RPCs while keeping status read-only", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.codeLspStatus)).toBe(AuthOrchestrationReadScope);
    for (const method of [
      WS_METHODS.filesystemBrowse,
      WS_METHODS.codeLspSyncDocument,
      WS_METHODS.codeLspComplete,
      WS_METHODS.codeLspHover,
      WS_METHODS.codeLspDefinition,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationOperateScope);
    }
  });
});
