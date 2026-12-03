import { describe, expect, it } from "vite-plus/test";

import { T3_BROWSER_CONTROL_POLICY } from "../browserControlPolicy.ts";
import {
  buildVmAgentContext,
  withVmAgentContext,
  withVmAgentRulesOverflowNotice,
} from "./vmAgentContext.ts";

const agent = { name: "Scout", purpose: "Watch the Okta tenant thread" };

describe("buildVmAgentContext", () => {
  it("identifies the agent and carries its standing purpose", () => {
    const context = buildVmAgentContext(agent);
    expect(context).toContain("You are Scout");
    expect(context).toContain("Watch the Okta tenant thread");
  });

  it("asks for direction when no purpose is set", () => {
    expect(buildVmAgentContext({ name: "Scout", purpose: "   " })).toContain(
      "no standing purpose set yet",
    );
  });

  it("is the same text for the same agent, so session instructions stay cached", () => {
    expect(buildVmAgentContext(agent)).toBe(buildVmAgentContext({ ...agent, icon: "globe" }));
  });

  it("tells the agent to schedule and end its turn rather than poll for a clock time", () => {
    // An agent waiting for a noon follow-up stayed awake polling in-context
    // for hours, burning its context and leaving its run marked running.
    const context = buildVmAgentContext(agent);
    expect(context).toContain("END YOUR TURN");
    expect(context).toContain("Never poll in-context for a future moment");
  });

  it("describes the agent's cwd as its own isolated durable workspace", () => {
    const context = buildVmAgentContext(agent);
    expect(context).toContain("working directory isolated to this agent");
    expect(context).toContain("your own AGENTS.md");
    expect(context).toContain("use collaboration when work must cross agent boundaries");
  });

  it("keeps the tab reuse and cleanup rules", () => {
    const context = buildVmAgentContext(agent);
    expect(context).toContain("preview_close");
    expect(context).toContain("never close a reused tab merely as cleanup");
    expect(context).toContain("Use only your own tab IDs");
    expect(context).toContain("preview_upload");
  });

  it("repeats the browser policy only when asked", () => {
    expect(buildVmAgentContext(agent)).not.toContain(T3_BROWSER_CONTROL_POLICY);
    expect(buildVmAgentContext(agent, { includeBrowserPolicy: true })).toContain(
      T3_BROWSER_CONTROL_POLICY,
    );
  });

  it("keeps waiting-on-you requests out of the independent notification channel", () => {
    const context = buildVmAgentContext(agent);
    expect(context).toContain("waiting-on-you card is already the alert");
    expect(context).toContain("NEVER call `notify_user` for the same request");
    expect(context).toContain("independent informational updates that require no user action");
  });

  it("says which agent a delegated worker acts as and that the auto-approval switch decides", () => {
    const context = buildVmAgentContext(agent);
    expect(context).toContain("Your side chats act as you with both tools.");
    expect(context).toContain("the agent whose chat it was forked from");
    expect(context).toContain("the target agent for work you delegate to it");
    expect(context).toContain(
      "tasks you create or change activate at once, whoever started your turn",
    );
    expect(context).toContain(
      "tasks added or changed in a turn another chat started, wait for their approval",
    );
    expect(context).toContain("Any chat can message you the same way");
  });

  it("tells the agent its dashboard can be an HTML/CSS web surface", () => {
    const context = buildVmAgentContext(agent);
    expect(context).toContain("`html` dashboard with optional CSS");
    expect(context).toContain("opaque sandbox");
  });

  it("stays far smaller than the browser policy it no longer repeats", () => {
    expect(buildVmAgentContext(agent).length).toBeLessThan(3_500);
  });
});

describe("withVmAgentContext", () => {
  it("wraps a user message without losing the context block", () => {
    const wrapped = withVmAgentContext("check the inbox", agent);
    expect(wrapped).toContain("<solla_vm_agent_context>");
    expect(wrapped).toContain("<vm_agent_user_message>\ncheck the inbox\n</vm_agent_user_message>");
  });

  it("emits the bare context when there is no user message", () => {
    expect(withVmAgentContext("   ", agent)).not.toContain("<vm_agent_user_message>");
  });
});

describe("withVmAgentRulesOverflowNotice", () => {
  it("leaves the message alone while AGENTS.md is within budget", () => {
    expect(withVmAgentRulesOverflowNotice("check the inbox", null)).toBe("check the inbox");
  });

  it("asks the agent to compact an oversized AGENTS.md on each message", () => {
    const noticed = withVmAgentRulesOverflowNotice("check the inbox", {
      characters: 564_873,
      loadedCharacters: 99_800,
    });
    expect(noticed).toContain("Your AGENTS.md is 564,873 characters");
    expect(noticed).toContain("first 99,800 characters");
    expect(noticed).toContain("compact AGENTS.md");
    expect(noticed?.endsWith("check the inbox")).toBe(true);
  });
});
