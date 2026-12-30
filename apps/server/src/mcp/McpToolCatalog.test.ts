import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ORCHESTRATOR_THREAD_ID, ThreadId } from "@t3tools/contracts";
import { SOLLA_MCP_TOOL_NAMES } from "@t3tools/shared/sollaToolCall";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { Tool } from "effect/unstable/ai";
import { describe, expect } from "vite-plus/test";

import {
  buildSollaMcpServerInstructions,
  SOLLA_MCP_SERVER_INSTRUCTIONS,
} from "./McpServerInstructions.ts";
import { DEFAULT_MCP_CAPABILITIES } from "./McpSessionRegistry.ts";
import {
  buildSollaToolMentionContext,
  computeAddedMcpTools,
  listAllCatalogMcpTools,
  mcpToolsForThreadScope,
  summarizeMcpToolDescription,
} from "./McpToolCatalog.ts";
import { VibeBoardTool } from "./toolkits/vibe/tools.ts";

describe("McpToolCatalog", () => {
  it("tells creators to collect and archive only their finished single-use side chats", () => {
    for (const instructions of [
      SOLLA_MCP_SERVER_INSTRUCTIONS,
      buildSollaMcpServerInstructions({ maxSubagents: 2 }),
    ]) {
      expect(instructions).toContain(
        "For each one-off side chat you created, collect its result when done",
      );
      expect(instructions).toContain(
        'then call workspace_orchestration with action="close_side_chat" and its exact threadId',
      );
      expect(instructions).toContain("archive it for restoration");
      expect(instructions).toContain(
        "Leave active, waiting, reusable, user-created and other agents’ chats alone.",
      );
    }
  });

  it("explains Solla features and gives the agent the available tool for each", () => {
    const scope = mcpToolsForThreadScope({
      threadId: ThreadId.make("feature-mentions"),
      capabilities: new Set(DEFAULT_MCP_CAPABILITIES),
    });
    const prompt = buildSollaToolMentionContext(
      "Create an @sidechat to document @action, @browser, @vibe and @t3-preview/open. Mention @SideChat once.",
      scope,
    );
    expect(prompt).toContain("Solla feature mentions in the user message:");
    expect(prompt).toContain("use t3-code MCP thread_collaboration. To create one");
    expect(prompt).toContain("action=create_side_chat");
    expect(prompt).toContain("use t3-code MCP preview_status.");
    expect(prompt).toContain("use t3-code MCP project_actions.");
    expect(prompt).toContain("use t3-code MCP vibe_board.");
    expect(prompt).toContain("@t3-preview/open maps to t3-code MCP: preview_open.");
    expect(prompt?.match(/@sidechat:/g)).toHaveLength(1);
  });

  it("describes a feature even when its tool is unavailable to the chat", () => {
    const prompt = buildSollaToolMentionContext("Explain @sidechat.", []);
    expect(prompt).toContain("@sidechat: A separate conversation");
    expect(prompt).toContain("thread_collaboration is unavailable to this chat.");
    expect(prompt).not.toContain("action=create_side_chat");
    expect(
      buildSollaToolMentionContext("Read @action.ts and install @action/plugin.", []),
    ).toBeUndefined();
  });

  it("resolves specific and category mentions to the current chat's tools", () => {
    const scope = mcpToolsForThreadScope({
      threadId: ThreadId.make("tool-mentions"),
      capabilities: new Set(["preview"]),
    });
    const text = "Use @t3-preview/open, @t3-preview/preview_status and @t3-artifacts.";
    const prompt = buildSollaToolMentionContext(text, scope);
    expect(prompt).toContain("@t3-preview/open maps to t3-code MCP: preview_open.");
    expect(prompt).toContain("@t3-preview/preview_status maps to t3-code MCP: preview_status.");
    expect(prompt).toContain("@t3-artifacts refers to t3-code MCP tools unavailable");
    expect(prompt).not.toContain("thread_artifact");
    expect(buildSollaToolMentionContext("Use (@t3-preview).", scope)).toContain("preview_snapshot");
    expect(
      buildSollaToolMentionContext("Install @expo/ui or inspect @t3-preview/file.ts.", scope),
    ).toBeUndefined();
    expect(buildSollaToolMentionContext("Use @t3-preview/no_such_tool.", scope)).toBeUndefined();
  });

  it("has a work-log presentation for every tool it registers", () => {
    // A tool missing from SOLLA_MCP_TOOL_NAMES shows as a raw `mcp__t3-code__…`
    // string in every chat: add it there and give it a sentence and icon.
    expect([...SOLLA_MCP_TOOL_NAMES].toSorted()).toEqual(
      listAllCatalogMcpTools()
        .map((tool) => tool.name)
        .toSorted(),
    );
  });

  it("scopes capability-gated tools per thread", () => {
    const regularThreadId = ThreadId.make("thread-regular");
    const defaultTools = mcpToolsForThreadScope({
      threadId: regularThreadId,
      capabilities: new Set(DEFAULT_MCP_CAPABILITIES),
    }).map((tool) => tool.name);

    expect(defaultTools).toContain("present_ship_it");
    expect(defaultTools).toContain("thread_artifact");
    expect(defaultTools).toContain("thread_history_query");
    expect(defaultTools).toContain("workspace_consult");
    expect(defaultTools).toContain("vibe_board");
    expect(defaultTools).not.toContain("vibe_submit_work");
    expect(defaultTools).toContain("preview_snapshot");
    expect(defaultTools).toContain("preview_request_credentials");
    expect(defaultTools).not.toContain("agent_workspace");
    expect(defaultTools).not.toContain("agent_builder");

    const vmTools = mcpToolsForThreadScope({
      threadId: regularThreadId,
      capabilities: new Set([...DEFAULT_MCP_CAPABILITIES, "vm"]),
    }).map((tool) => tool.name);
    expect(vmTools).toContain("agent_workspace");
    expect(vmTools).not.toContain("agent_builder");

    const builderTools = mcpToolsForThreadScope({
      threadId: regularThreadId,
      capabilities: new Set([...DEFAULT_MCP_CAPABILITIES, "agent-builder"]),
    }).map((tool) => tool.name);
    expect(builderTools).toContain("agent_builder");
    expect(builderTools).not.toContain("agent_workspace");

    // Orchestrator always holds workspace_orchestration and vibe_board even without "collaboration".
    const orchestratorTools = mcpToolsForThreadScope({
      threadId: ORCHESTRATOR_THREAD_ID,
      capabilities: new Set(),
    }).map((tool) => tool.name);
    expect(orchestratorTools).toContain("workspace_orchestration");
    expect(orchestratorTools).toContain("vibe_board");
    expect(orchestratorTools).not.toContain("workspace_consult");

    // Vibe reviewer chats receive standard MCP tools (including read-only vibe_board,
    // collaboration, preview, and terminals) along with reviewer-specific Vibe tools.
    const reviewerTools = mcpToolsForThreadScope({
      threadId: ThreadId.make("vibe-review:item-1:1"),
      capabilities: new Set([...DEFAULT_MCP_CAPABILITIES, "vibe"]),
    }).map((tool) => tool.name);
    expect(reviewerTools).toContain("vibe_board");
    expect(reviewerTools).toContain("workspace_consult");
    expect(reviewerTools).toContain("thread_collaboration");
    expect(reviewerTools).toContain("thread_artifact");
    expect(reviewerTools).toContain("thread_history_query");
    expect(reviewerTools).toContain("preview_snapshot");
    expect(reviewerTools).toContain("vibe_ci_receipts");
    expect(reviewerTools).toContain("vibe_report_progress");
    expect(reviewerTools).toContain("vibe_submit_review");
    expect(reviewerTools).toContain("vibe_verification");
    expect(reviewerTools).not.toContain("agent_builder");
    expect(reviewerTools).not.toContain("agent_workspace");

    // Vibe advisor chats receive standard MCP tools including vibe_board and collaboration,
    // without reviewer-only vibe_ci_receipts.
    const advisorTools = mcpToolsForThreadScope({
      threadId: ThreadId.make("vibe-advisor:item-1:start"),
      capabilities: new Set(DEFAULT_MCP_CAPABILITIES),
    }).map((tool) => tool.name);
    expect(advisorTools).toContain("vibe_board");
    expect(advisorTools).toContain("workspace_consult");
    expect(advisorTools).toContain("thread_collaboration");
    expect(advisorTools).toContain("thread_artifact");
    expect(advisorTools).toContain("thread_history_query");
    expect(advisorTools).toContain("preview_snapshot");
    expect(advisorTools).not.toContain("vibe_ci_receipts");
  });

  it("computes only newly added tools relative to a known baseline", () => {
    const current = mcpToolsForThreadScope({
      threadId: ThreadId.make("thread-delta"),
      capabilities: new Set(DEFAULT_MCP_CAPABILITIES),
    });
    const baselineWithoutTwo = current
      .map((tool) => tool.name)
      .filter((name) => name !== "present_ship_it" && name !== "thread_artifact");

    const added = computeAddedMcpTools(baselineWithoutTwo, current);
    expect(added.map((tool) => tool.name)).toEqual(["present_ship_it", "thread_artifact"]);
    expect(
      computeAddedMcpTools(
        current.map((tool) => tool.name),
        current,
      ),
    ).toEqual([]);
  });

  it("summarizes tool descriptions to a clean single line", () => {
    expect(
      summarizeMcpToolDescription(
        "  Publish durable previews.\n\nSecond sentence with extra details. ",
      ),
    ).toBe("Publish durable previews.");
    const longSentence = "A".repeat(240);
    const summarized = summarizeMcpToolDescription(longSentence);
    expect(summarized.length).toBeLessThanOrEqual(180);
    expect(summarized.endsWith("…")).toBe(true);
  });

  it.effect("covers every toolkit registered in McpHttpServer", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const httpPath = yield* path.fromFileUrl(new URL("./McpHttpServer.ts", import.meta.url));
      const catalogPath = yield* path.fromFileUrl(new URL("./McpToolCatalog.ts", import.meta.url));
      const [httpServerSource, catalogSource] = yield* Effect.all([
        fs.readFileString(httpPath),
        fs.readFileString(catalogPath),
      ]);

      const registeredToolkitNames = [
        ...new Set(
          Array.from(
            httpServerSource.matchAll(/McpServer\.toolkit\(\s*([A-Za-z0-9_]+)\s*,?\s*\)/gu),
          )
            .map((match) => match[1])
            .filter((name): name is string => Boolean(name)),
        ),
      ];
      expect(registeredToolkitNames.length).toBeGreaterThan(10);
      for (const toolkitName of registeredToolkitNames) {
        expect(
          catalogSource,
          `${toolkitName} is registered in McpHttpServer.ts but missing from McpToolCatalog.ts`,
        ).toContain(toolkitName);
      }
      // PreviewSnapshotTool is registered imperatively in McpHttpServer.ts.
      expect(listAllCatalogMcpTools().map((tool) => tool.name)).toContain("preview_snapshot");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("describes preInstallDrainMinutes without claiming deploys restart Solla", () => {
    const schema = Tool.getJsonSchema(VibeBoardTool) as {
      readonly properties?: Record<string, { readonly description?: string }>;
    };
    const paramDescription = schema.properties?.preInstallDrainMinutes?.description ?? "";
    const toolDescription = VibeBoardTool.description ?? "";

    expect(paramDescription).toContain("before starting a deploy");
    expect(paramDescription).not.toMatch(/restarts?\s+Solla/i);
    expect(toolDescription).toContain("preInstallDrainMinutes");
    expect(schema.properties?.deployAlsoInstallsOn?.description).toContain("connectedComputers");
    expect(toolDescription).toContain("deployAlsoInstallsOn");
    expect(toolDescription).not.toMatch(/restarts?\s+Solla/i);
    expect(SOLLA_MCP_SERVER_INSTRUCTIONS).toContain("vibe_board");
    expect(SOLLA_MCP_SERVER_INSTRUCTIONS).not.toMatch(/restarts?\s+Solla/i);
  });
});
