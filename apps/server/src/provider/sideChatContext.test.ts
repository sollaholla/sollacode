import { describe, expect, it } from "vite-plus/test";

import { T3_BROWSER_CONTROL_POLICY } from "../browserControlPolicy.ts";
import { AGENT_CONTINUE_PROMPT, AGENT_CONTINUE_PROMPT_WITH_RULES } from "@t3tools/shared/agentMode";
import { RESUME_PROMPT } from "@t3tools/shared/resumePrompt";

import {
  SIDE_CHAT_FOLLOW_UP_NOTE,
  SOLLA_MCP_AGENT_CONTEXT,
  withPromotedChatContext,
  withSideChatAgentContext,
  withSideChatFollowUpNote,
} from "./sideChatContext.ts";

describe("withSideChatAgentContext", () => {
  it("makes the forked agent concurrency-aware without replacing the user's request", () => {
    const prompt = withSideChatAgentContext("Compare the two approaches.");

    expect(prompt).toContain("interactive side-chat sub-agent");
    expect(prompt).toContain("main conversation as concurrent work");
    expect(prompt).toContain("mcp__t3-code__thread_collaboration");
    expect(prompt).toContain("Do not call the unqualified name");
    expect(prompt).not.toContain("Claude Code");
    expect(prompt).toContain("Do not edit files");
    expect(prompt).toContain(T3_BROWSER_CONTROL_POLICY);
    expect(prompt).toContain("Compare the two approaches.");
  });

  it("says the main chat's earlier work is not the side chat's, and resumes don't change that", () => {
    const prompt = withSideChatAgentContext("Is meshlet skinning worth it?");
    expect(prompt).toContain("You are not the main chat.");
    expect(prompt).toContain("belong to the main chat, which is still doing them");
    expect(prompt).toContain("unless the main chat created this side chat specifically");
    expect(prompt).toContain("None of them is permission to take up the main chat's work");
  });

  it("reminds a side chat on every automatic resume or continue, once", () => {
    for (const prompt of [RESUME_PROMPT, AGENT_CONTINUE_PROMPT, AGENT_CONTINUE_PROMPT_WITH_RULES]) {
      const sent = withSideChatFollowUpNote(prompt) ?? "";
      expect(sent.startsWith(prompt)).toBe(true);
      expect(sent.endsWith(SIDE_CHAT_FOLLOW_UP_NOTE)).toBe(true);
      expect(withSideChatFollowUpNote(sent)).toBe(sent);
    }
    // The person's own messages go as written.
    expect(withSideChatFollowUpNote("Continue with the install")).toBe("Continue with the install");
    expect(withSideChatFollowUpNote(undefined)).toBeUndefined();
  });

  it("leaves out the browser policy where the session already has it", () => {
    const prompt = withSideChatAgentContext("Compare.", { includeBrowserPolicy: false });
    expect(prompt).not.toContain(T3_BROWSER_CONTROL_POLICY);
    expect(prompt).toContain("read-only investigation");
  });

  it("still supplies the guard context for attachment-only turns", () => {
    expect(withSideChatAgentContext(undefined)).toContain("read-only investigation");
  });

  it("lifts the side-chat limits for a promoted chat without replacing the request", () => {
    const prompt = withPromotedChatContext("Now fix it.");

    expect(prompt).toContain("promoted to a standalone main conversation");
    expect(prompt).toContain("no longer applies");
    expect(prompt).toContain("create your own side chats");
    expect(prompt.endsWith("Now fix it.")).toBe(true);
    expect(withPromotedChatContext(undefined)).toContain("<solla_promoted_chat_context>");
  });

  it("explains that Solla's credential-bound MCP server is runtime-injected", () => {
    expect(SOLLA_MCP_AGENT_CONTEXT).toContain(T3_BROWSER_CONTROL_POLICY);
    expect(SOLLA_MCP_AGENT_CONTEXT).toContain("injected in memory");
    expect(SOLLA_MCP_AGENT_CONTEXT).toContain("intentionally does not appear in .mcp.json");
    expect(SOLLA_MCP_AGENT_CONTEXT).toContain("mcp__t3-code__thread_collaboration");
    expect(SOLLA_MCP_AGENT_CONTEXT).toContain("mcp__t3-code__thread_history_query");
    expect(SOLLA_MCP_AGENT_CONTEXT).toContain("Do not infer");
  });
});
