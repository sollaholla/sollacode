import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  CommandId,
  MessageId,
  ORCHESTRATION_WS_METHODS,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import {
  RPC_REQUIRED_SCOPES,
  orchestrationCommandRequiresTerminalScope,
  previewOpenRequiresTerminalScope,
  requiredScopeForRpcMethod,
  serverSettingsPatchRequiresTerminalScope,
  vibeBoardUpdateRequiresTerminalScope,
} from "./RpcAuthorization.ts";

describe("RPC authorization scopes", () => {
  it("declares exactly one scope for every RPC in the server group", () => {
    expect(new Set(Object.keys(RPC_REQUIRED_SCOPES))).toEqual(new Set(WsRpcGroup.requests.keys()));
  });

  it("gates supervised verification behind terminal:operate for host-operator sessions", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.vibeDurableJobs)).toBe(AuthTerminalOperateScope);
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

  it("allows read-only viewers to preview git diffs while keeping terminal and mutation RPCs gated", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.reviewGetDiffPreview)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(ORCHESTRATION_WS_METHODS.getTurnDiff)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(ORCHESTRATION_WS_METHODS.getFullThreadDiff)).toBe(
      AuthOrchestrationReadScope,
    );
  });

  it("requires interactive terminal scope to launch an executable", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.shellInspectExecutable)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.shellRunExecutable)).toBe(AuthTerminalOperateScope);
  });

  it("requires terminal or admin scopes for host process, input, elevation, clone, folder removal, and self-update RPCs", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.serverSignalProcess)).toBe(
      AuthTerminalOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.sourceControlCloneRepository)).toBe(
      AuthTerminalOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.projectsRemoveWithFolder)).toBe(
      AuthTerminalOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.remoteControlSendInput)).toBe(
      AuthTerminalOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.previewRemoteInput)).toBe(AuthTerminalOperateScope);
    expect(requiredScopeForRpcMethod(WS_METHODS.previewNavigate)).toBe(AuthTerminalOperateScope);
    expect(requiredScopeForRpcMethod(WS_METHODS.hostApprovalRespond)).toBe(
      AuthTerminalOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverUpdateProvider)).toBe(
      AuthTerminalOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverStartStorageCleanup)).toBe(
      AuthTerminalOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverStartHostRepair)).toBe(
      AuthTerminalOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverCreateClaudeAccount)).toBe(
      AuthTerminalOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverStartProviderAccountSwitch)).toBe(
      AuthTerminalOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverLegacyStartProviderAccountSwitch)).toBe(
      AuthTerminalOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverGetProviderAccountSwitch)).toBe(
      AuthTerminalOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverOpenProviderAccountSwitchAuthLink)).toBe(
      AuthTerminalOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverSubmitProviderAccountSwitchCode)).toBe(
      AuthTerminalOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverCancelProviderAccountSwitch)).toBe(
      AuthTerminalOperateScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverUpdateServer)).toBe(AuthAccessWriteScope);
  });

  it("gates where a Vibe board puts its worktrees behind terminal:operate", () => {
    expect(vibeBoardUpdateRequiresTerminalScope({})).toBe(false);
    expect(vibeBoardUpdateRequiresTerminalScope({ worktreesDir: "/work/trees" })).toBe(true);
    // Going back to the default is the same setting.
    expect(vibeBoardUpdateRequiresTerminalScope({ worktreesDir: null })).toBe(true);
    expect(vibeBoardUpdateRequiresTerminalScope({ worktreeReserveBytes: 0 })).toBe(true);
    expect(vibeBoardUpdateRequiresTerminalScope({ useBackupWorktrees: false })).toBe(true);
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
    expect(serverSettingsPatchRequiresTerminalScope({ providerInstanceChanges: {} })).toBe(true);
    expect(serverSettingsPatchRequiresTerminalScope({ remoteElevationApproval: true })).toBe(true);
    expect(serverSettingsPatchRequiresTerminalScope({ passkeyApprovalRequired: false })).toBe(true);
    expect(
      serverSettingsPatchRequiresTerminalScope({ providers: { muse: { trustWorkspace: true } } }),
    ).toBe(true);
    expect(serverSettingsPatchRequiresTerminalScope({ agentModeAnswers: true })).toBe(true);
    expect(serverSettingsPatchRequiresTerminalScope({ agentModeAutoShip: true })).toBe(true);
    expect(serverSettingsPatchRequiresTerminalScope({ startChatsInAgentMode: true })).toBe(true);
    expect(
      serverSettingsPatchRequiresTerminalScope({
        backupWorktreesDir: "/Volumes/ExternalSSD/solla-worktrees",
      }),
    ).toBe(true);
    expect(serverSettingsPatchRequiresTerminalScope({ backupWorktreesEnabled: false })).toBe(true);
    expect(serverSettingsPatchRequiresTerminalScope({ backupWorktreesBelowGb: null })).toBe(true);
    expect(serverSettingsPatchRequiresTerminalScope({ threadModelPolicies: {} })).toBe(true);
    expect(serverSettingsPatchRequiresTerminalScope({ archivedThreadAutoDelete: true })).toBe(true);
    expect(serverSettingsPatchRequiresTerminalScope({ attachmentRetentionHours: 24 })).toBe(true);
    expect(
      serverSettingsPatchRequiresTerminalScope({
        sourceControlWritingStyle: { customInstructions: "override" },
      }),
    ).toBe(true);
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

  it("gates host workspace root registration, script mutations, worktree retargeting, and bootstrap setup scripts behind terminal:operate", () => {
    expect(
      orchestrationCommandRequiresTerminalScope({
        type: "project.create",
        commandId: CommandId.make("cmd-1"),
        projectId: ProjectId.make("proj-1"),
        title: "Acme",
        workspaceRoot: "/Users/me/acme",
        createdAt: "2026-12-06T00:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      orchestrationCommandRequiresTerminalScope({
        type: "project.create",
        commandId: CommandId.make("cmd-1b"),
        projectId: ProjectId.make("proj-1"),
        title: "Acme",
        workspaceRoot: "/Users/me/acme",
        createWorkspaceRootIfMissing: true,
        createdAt: "2026-12-06T00:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      orchestrationCommandRequiresTerminalScope({
        type: "project.meta.update",
        commandId: CommandId.make("cmd-1c"),
        projectId: ProjectId.make("proj-1"),
        workspaceRoot: "/Users/me/other",
      }),
    ).toBe(true);
    expect(
      orchestrationCommandRequiresTerminalScope({
        type: "thread.create",
        commandId: CommandId.make("cmd-1d"),
        threadId: ThreadId.make("thread-1"),
        projectId: ProjectId.make("proj-1"),
        title: "Thread",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/Users/me/other-worktree",
        createdAt: "2026-12-06T00:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      orchestrationCommandRequiresTerminalScope({
        type: "thread.create",
        commandId: CommandId.make("cmd-1e"),
        threadId: ThreadId.make("thread-2"),
        projectId: ProjectId.make("proj-1"),
        title: "Thread",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt: "2026-12-06T00:00:00.000Z",
      }),
    ).toBe(false);
    expect(
      orchestrationCommandRequiresTerminalScope({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-1f"),
        threadId: ThreadId.make("thread-1"),
        worktreePath: "/Users/me/other-worktree",
      }),
    ).toBe(true);
    expect(
      orchestrationCommandRequiresTerminalScope({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-1g"),
        threadId: ThreadId.make("thread-1"),
        title: "Renamed Thread",
      }),
    ).toBe(false);
    expect(previewOpenRequiresTerminalScope({})).toBe(false);
    expect(previewOpenRequiresTerminalScope({ url: "http://127.0.0.1:5733" })).toBe(true);
    expect(
      orchestrationCommandRequiresTerminalScope({
        type: "project.meta.update",
        commandId: CommandId.make("cmd-2"),
        projectId: ProjectId.make("proj-1"),
        scripts: [
          {
            id: "setup",
            name: "Setup",
            command: "echo hi",
            icon: "play",
            runOnWorktreeCreate: true,
          },
        ],
      }),
    ).toBe(true);
    expect(
      orchestrationCommandRequiresTerminalScope({
        type: "project.meta.update",
        commandId: CommandId.make("cmd-3"),
        projectId: ProjectId.make("proj-1"),
        title: "Renamed",
      }),
    ).toBe(false);
    expect(
      orchestrationCommandRequiresTerminalScope({
        type: "project.meta.update",
        commandId: CommandId.make("cmd-4"),
        projectId: ProjectId.make("proj-1"),
        scripts: [],
      }),
    ).toBe(true);
    expect(
      orchestrationCommandRequiresTerminalScope({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-5"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: MessageId.make("msg-1"),
          role: "user",
          text: "Hello",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        bootstrap: {
          runSetupScript: true,
        },
        createdAt: "2026-12-06T00:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      orchestrationCommandRequiresTerminalScope({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-5b"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: MessageId.make("msg-1"),
          role: "user",
          text: "Hello",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        bootstrap: {
          createThread: {
            projectId: ProjectId.make("proj-1"),
            title: "Bootstrapped worktree thread",
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5.4",
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "feature/test",
            worktreePath: "/tmp/external-host-dir",
            createdAt: "2026-12-06T00:00:00.000Z",
          },
        },
        createdAt: "2026-12-06T00:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      orchestrationCommandRequiresTerminalScope({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-5c"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: MessageId.make("msg-1"),
          role: "user",
          text: "Hello",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        bootstrap: {
          createThread: {
            projectId: ProjectId.make("proj-1"),
            title: "Bootstrapped project-root thread",
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5.4",
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt: "2026-12-06T00:00:00.000Z",
          },
        },
        createdAt: "2026-12-06T00:00:00.000Z",
      }),
    ).toBe(false);
    expect(
      orchestrationCommandRequiresTerminalScope({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-6"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: MessageId.make("msg-1"),
          role: "user",
          text: "Hello",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAt: "2026-12-06T00:00:00.000Z",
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

  it("gates global standing rules import and settings edits on terminal scope while allowing read-scoped status probes", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.serverGetGlobalStandingRulesStatus)).toBe(
      AuthOrchestrationReadScope,
    );
    expect(requiredScopeForRpcMethod(WS_METHODS.serverImportGlobalStandingRules)).toBe(
      AuthTerminalOperateScope,
    );
    expect(
      serverSettingsPatchRequiresTerminalScope({
        globalStandingRules: "Follow conservative retest.",
      }),
    ).toBe(true);
  });
});
