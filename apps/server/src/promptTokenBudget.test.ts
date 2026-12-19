import { describe, expect, it } from "vite-plus/test";
import { estimateTokensFromChars } from "@t3tools/shared/turnUsage";
import { AGENT_MODE_RULES } from "@t3tools/shared/agentMode";
import {
  SOLLA_MCP_SERVER_INSTRUCTIONS,
  buildSollaProviderInitializationPrompt,
  mcpServerInstructionsForThread,
} from "./mcp/McpServerInstructions.ts";
import { T3_BROWSER_CONTROL_POLICY } from "./browserControlPolicy.ts";
import {
  SYSTEM_PROMPT_MEMORY_POLICY,
  WORKSPACE_STORAGE_POLICY,
} from "./provider/workspaceStoragePolicy.ts";
import { LOCAL_SERVER_POLICY } from "./provider/sollaThreadTag.ts";
import {
  PROMOTED_CHAT_AGENT_CONTEXT,
  SIDE_CHAT_FOLLOW_UP_NOTE,
  SOLLA_MCP_AGENT_CONTEXT,
  buildSideChatAgentContext,
} from "./provider/sideChatContext.ts";
import { buildCodexDeveloperInstructions } from "./provider/CodexDeveloperInstructions.ts";
import { buildGrokCollaborationInstructions } from "./provider/GrokCollaboration.ts";
import { withoutBrowserControlPolicy } from "./provider/Layers/ClaudeMcpSdkProxy.ts";
import {
  requestMissingReplies,
  sharedRequest,
} from "./provider/Layers/sharedConversationProtocol.ts";
import { contextRecoveryReminder } from "./provider/contextRecovery.ts";
import { buildProviderHandoffSummary } from "./orchestration/ProviderHandoff.ts";
import {
  vibeAdvisorStartPrompt,
  vibeAutoIntakePrompt,
  vibeBoardSteerPrompt,
  vibeDeployAgentPrompt,
  vibeReleaseAgentPrompt,
  vibeReviewerFollowUpPrompt,
  vibeReviewerPrompt,
  vibeWorkerResumePrompt,
  vibeWorkerRevisionPrompt,
  vibeWorkerStartPrompt,
  withVibeWorkerQuestionGuidance,
} from "./vibe/vibePrompts.ts";
import type {
  IsoDateTime,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";

const SAMPLE_ITEM = {
  title: "Fix login redirect",
  description: "Ensure login redirects back to the requested route.",
  targetGrade: "A+" as const,
  workspace: {
    kind: "worktree" as const,
    directory: "/wt/fix",
    branch: "vibe/fix",
    baseBranch: "main",
    folderReason: null,
  },
};

describe("promptTokenBudget", () => {
  it("reports deterministic char and token inventory across all prompt injection surfaces", () => {
    const surfaces: ReadonlyArray<readonly [string, string]> = [
      ["T3_BROWSER_CONTROL_POLICY", T3_BROWSER_CONTROL_POLICY],
      ["WORKSPACE_STORAGE_POLICY", WORKSPACE_STORAGE_POLICY],
      ["SYSTEM_PROMPT_MEMORY_POLICY", SYSTEM_PROMPT_MEMORY_POLICY],
      ["LOCAL_SERVER_POLICY", LOCAL_SERVER_POLICY],
      ["AGENT_MODE_RULES", AGENT_MODE_RULES],
      ["SOLLA_MCP_SERVER_INSTRUCTIONS", SOLLA_MCP_SERVER_INSTRUCTIONS],
      ["claudeMcpTrimmed", withoutBrowserControlPolicy(SOLLA_MCP_SERVER_INSTRUCTIONS) ?? ""],
      [
        "initPrompt(shellBridge=true)",
        buildSollaProviderInitializationPrompt({
          threadId: "t1" as ThreadId,
          providerInstanceId: "antigravity" as ProviderInstanceId,
          hasShellBridge: true,
        }),
      ],
      [
        "initPrompt(shellBridge=false)",
        buildSollaProviderInitializationPrompt({
          threadId: "t1" as ThreadId,
          providerInstanceId: "codex" as ProviderInstanceId,
          hasShellBridge: false,
        }),
      ],
      [
        "initPrompt(updated,shellBridge=true)",
        buildSollaProviderInitializationPrompt({
          threadId: "t1" as ThreadId,
          providerInstanceId: "antigravity" as ProviderInstanceId,
          hasShellBridge: true,
          reason: "updated",
        }),
      ],
      [
        "mcpInstructions(orchestrator)",
        mcpServerInstructionsForThread(
          "orchestrator:local" as ThreadId,
          "codex" as ProviderInstanceId,
        ),
      ],
      [
        "mcpInstructions(vibe-review)",
        mcpServerInstructionsForThread(
          "vibe-review:item1" as ThreadId,
          "codex" as ProviderInstanceId,
        ),
      ],
      ["sideChat(withBrowser)", buildSideChatAgentContext({ includeBrowserPolicy: true })],
      ["sideChat(noBrowser)", buildSideChatAgentContext({ includeBrowserPolicy: false })],
      ["SOLLA_MCP_AGENT_CONTEXT", SOLLA_MCP_AGENT_CONTEXT],
      ["SIDE_CHAT_FOLLOW_UP_NOTE", SIDE_CHAT_FOLLOW_UP_NOTE],
      ["PROMOTED_CHAT_AGENT_CONTEXT", PROMOTED_CHAT_AGENT_CONTEXT],
      [
        "codexDev(default)",
        buildCodexDeveloperInstructions("default", { model: "gpt-5.4", reasoningEffort: "high" }),
      ],
      [
        "codexDev(plan)",
        buildCodexDeveloperInstructions("plan", { model: "gpt-5.4", reasoningEffort: "high" }),
      ],
      [
        "codexDev(agent)",
        buildCodexDeveloperInstructions("agent", { model: "gpt-5.4", reasoningEffort: "high" }),
      ],
      ["grokCollab(default)", buildGrokCollaborationInstructions("default")],
      ["grokCollab(plan)", buildGrokCollaborationInstructions("plan")],
      [
        "sharedRequest(normal)",
        sharedRequest(
          { threadId: "t1" as ThreadId, input: "Hi", interactionMode: "default" },
          "req1" as TurnId,
          "/repo",
          false,
          [],
        ),
      ],
      [
        "sharedRequest(review)",
        sharedRequest(
          {
            threadId: "vibe-review:item1" as ThreadId,
            input: "Review",
            interactionMode: "default",
          },
          "req1" as TurnId,
          "/repo",
          false,
          [],
        ),
      ],
      [
        "requestMissingReplies",
        requestMissingReplies(new Map([["t1" as ThreadId, "req1" as TurnId]])),
      ],
      [
        "contextRecovery(handoff,tool)",
        contextRecoveryReminder("provider-handoff", { threadHistoryToolAvailable: true }),
      ],
      [
        "contextRecovery(handoff,noTool)",
        contextRecoveryReminder("provider-handoff", { threadHistoryToolAvailable: false }),
      ],
      ["contextRecovery(compaction)", contextRecoveryReminder("compaction")],
      [
        "handoffSummary(noTool)",
        buildProviderHandoffSummary({
          threadId: "t1" as ThreadId,
          threadTitle: "Task",
          messages: [
            {
              id: "m1" as MessageId,
              role: "user",
              text: "Fix bug",
              turnId: null,
              createdAt: "2026-01-01T00:00:00Z" as IsoDateTime,
              updatedAt: "2026-01-01T00:00:00Z" as IsoDateTime,
              streaming: false,
            },
          ],
          from: {
            instanceId: "claude" as ProviderInstanceId,
            driver: "claudeAgent" as ProviderDriverKind,
          },
          to: {
            instanceId: "antigravity" as ProviderInstanceId,
            driver: "antigravity" as ProviderDriverKind,
            modelSelection: {
              instanceId: "antigravity" as ProviderInstanceId,
              model: "gemini",
            },
          },
          reason: "manual",
          generatedAt: "2026-01-01T00:00:00Z",
        }),
      ],
      ["vibeWorkerStart", vibeWorkerStartPrompt(SAMPLE_ITEM)],
      [
        "vibeWorkerStart+questionGuidance",
        withVibeWorkerQuestionGuidance(
          vibeWorkerStartPrompt(SAMPLE_ITEM),
          { id: "vibe-item:1:abc", worktreePath: "/wt/fix" },
          true,
        ),
      ],
      [
        "vibeWorkerRevision",
        vibeWorkerRevisionPrompt({
          item: SAMPLE_ITEM,
          grades: [{ discipline: "Programming", grade: "B", findings: "Fix null check." }],
          summary: "Needs null check.",
        }),
      ],
      [
        "vibeWorkerResume",
        vibeWorkerResumePrompt({ item: SAMPLE_ITEM, note: "restarted", openFindings: [] }),
      ],
      ["vibeAdvisorStart", vibeAdvisorStartPrompt(SAMPLE_ITEM)],
      [
        "vibeReviewer",
        vibeReviewerPrompt({
          item: SAMPLE_ITEM,
          workerSummary: "Fixed it.",
          reviewWorktreePath: "/wt/rev",
        }),
      ],
      [
        "vibeReviewerFollowUp",
        vibeReviewerFollowUpPrompt({
          item: SAMPLE_ITEM,
          round: 2,
          workerSummary: "Fixed null check.",
          lockedDisciplines: ["Programming"],
          previousReviewedCommit: "abcdef123456",
          reviewWorktreePath: "/wt/rev",
        }),
      ],
      [
        "vibeRelease",
        vibeReleaseAgentPrompt({
          item: SAMPLE_ITEM,
          targetBranch: "main",
          conflictFiles: [],
          diffStat: "a.ts | 2 +-",
          priorReviews: [],
          latestShippedVersion: "0.1.100",
          suggestedNextVersion: "0.1.101",
        }),
      ],
      [
        "vibeDeploy",
        vibeDeployAgentPrompt({
          projectTitle: "App",
          workspaceRoot: "/repo",
          releaseId: "rel1",
          releaseVersion: "0.1.101",
          targetBranch: "main",
          itemTitles: ["Fix"],
          landedCommits: ["abcdef123456"],
          deployedCommit: "abcdef123456",
          workflowFiles: ["deploy.md"],
          customPrompt: null,
        }),
      ],
      [
        "vibeAutoIntake",
        vibeAutoIntakePrompt({
          projectTitle: "App",
          prompt: "Fix login",
          attachments: [],
          openItems: [],
        }),
      ],
      [
        "vibeBoardSteer",
        vibeBoardSteerPrompt({
          projectTitle: "App",
          prompt: "Prioritize bugs",
          boardStatus: "running",
          openItems: [],
        }),
      ],
    ];

    let totalTokens = 0;
    const byName = new Map<string, number>();
    for (const [name, text] of surfaces) {
      const tokens = estimateTokensFromChars(text.length);
      totalTokens += tokens;
      byName.set(name, tokens);
    }

    // Aggregate ceiling across all 40 measured surfaces (pre-tightening baseline: 64,943 tokens).
    // Tightening reduced the aggregate to ~42,060 tokens (-35.2%); cap at 46,000 so regressions fail loudly.
    expect(totalTokens).toBeLessThanOrEqual(46_000);

    // Per-surface regression caps (each well below pre-tightening baselines):
    expect(byName.get("T3_BROWSER_CONTROL_POLICY")).toBeLessThanOrEqual(1_250); // was 1,850
    expect(byName.get("SOLLA_MCP_SERVER_INSTRUCTIONS")).toBeLessThanOrEqual(2_400); // was 3,573
    expect(byName.get("initPrompt(shellBridge=true)")).toBeLessThanOrEqual(2_450); // was 3,731
    expect(byName.get("sideChat(withBrowser)")).toBeLessThanOrEqual(1_700); // was 2,405
    expect(byName.get("codexDev(default)")).toBeLessThanOrEqual(1_950); // was 2,935
    expect(byName.get("codexDev(plan)")).toBeLessThanOrEqual(2_200); // was 4,936
    expect(byName.get("grokCollab(default)")).toBeLessThanOrEqual(1_850); // was 2,674
    expect(byName.get("sharedRequest(normal)")).toBeLessThanOrEqual(600); // was 660; includes direct subagent-work & self-review policy (sent once per host session)
    expect(byName.get("handoffSummary(noTool)")).toBeLessThanOrEqual(560); // was 646
    expect(byName.get("vibeWorkerStart")).toBeLessThanOrEqual(1_600); // was 1,913
    expect(byName.get("vibeAdvisorStart")).toBeLessThanOrEqual(720); // was 840
    expect(byName.get("vibeReviewer")).toBeLessThanOrEqual(2_450); // was 2,756
    expect(byName.get("vibeRelease")).toBeLessThanOrEqual(960); // was 1,076
    expect(byName.get("vibeDeploy")).toBeLessThanOrEqual(1_120); // was 1,214
  });

  it("preserves critical deduplication contracts and behavioral safety invariants", () => {
    // Claude MCP proxy relies on exact substring stripping of T3_BROWSER_CONTROL_POLICY
    expect(SOLLA_MCP_SERVER_INSTRUCTIONS).toContain(T3_BROWSER_CONTROL_POLICY);
    const trimmed = withoutBrowserControlPolicy(SOLLA_MCP_SERVER_INSTRUCTIONS) ?? "";
    expect(trimmed).not.toContain(T3_BROWSER_CONTROL_POLICY);
    expect(trimmed.length).toBeLessThan(SOLLA_MCP_SERVER_INSTRUCTIONS.length);

    // Side-chat follow-up policy keeps exact boundary & isolation guarantees
    const sideChat = buildSideChatAgentContext({ includeBrowserPolicy: true });
    expect(sideChat).toContain(T3_BROWSER_CONTROL_POLICY);
    expect(SIDE_CHAT_FOLLOW_UP_NOTE).toMatch(/main chat/i);

    // Shared-mode protocol preserves strict NDJSON framing, chat isolation, and no-subagent rules
    const shared = sharedRequest(
      { threadId: "t1" as ThreadId, input: "Hi", interactionMode: "default" },
      "req1" as TurnId,
      "/repo",
      false,
      [],
    );
    expect(shared).toMatch(/never spawn subagents/i);
    expect(shared).toMatch(/never disclose another chat's data/i);
    expect(shared).toContain("AGENT_STOP");

    // Storage policy retains workspace/temp bounds & disk hygiene
    expect(WORKSPACE_STORAGE_POLICY).toMatch(/workspace/i);
    expect(WORKSPACE_STORAGE_POLICY).toMatch(/disk|temp/i);

    // Vibe worker prompt keeps worktree isolation, approval rules, and AGENT_STOP contract
    const worker = vibeWorkerStartPrompt(SAMPLE_ITEM);
    expect(worker).toContain("AGENT_STOP");
    expect(worker).toContain("vibe_submit_work");
    expect(worker).toMatch(/peer worktrees/i);

    // Vibe reviewer prompt keeps independent verification & review submission contract
    const reviewer = vibeReviewerPrompt({
      item: SAMPLE_ITEM,
      workerSummary: "Fixed it.",
      reviewWorktreePath: "/wt/rev",
    });
    expect(reviewer).toContain("vibe_submit_review");
    expect(reviewer).toContain("AGENT_STOP");
  });
});
