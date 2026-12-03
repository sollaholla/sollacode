import { ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { T3_BROWSER_CONTROL_POLICY } from "../browserControlPolicy.ts";
import {
  clearSessionAgentContext,
  recordSessionAgentContextDelivered,
  sessionAgentContextFor,
  withSessionAgentContextForRoute,
} from "./sessionAgentContext.ts";
import { RESUME_PROMPT } from "@t3tools/shared/resumePrompt";

import { PROMOTED_CHAT_AGENT_CONTEXT, SIDE_CHAT_FOLLOW_UP_NOTE } from "./sideChatContext.ts";

const threadId = ThreadId.make("session-context-test");
const vmAgentIdentity = { name: "Scout", purpose: "Watch the inbox" };
const agentContext = sessionAgentContextFor({ isSideChat: false, vmAgentIdentity });
const route = {
  threadId,
  context: agentContext,
  vmAgentIdentity,
  includeBrowserPolicy: false,
} as const;

afterEach(() => clearSessionAgentContext(threadId));

describe("withSessionAgentContextForRoute", () => {
  it("reminds a side chat it is not the main chat on an automatic resume, even mid-session", () => {
    const sideChatContext = sessionAgentContextFor({ isSideChat: true, vmAgentIdentity: null });
    recordSessionAgentContextDelivered(threadId, sideChatContext ?? undefined);
    const sideRoute = {
      threadId,
      context: sideChatContext,
      delivery: "session-start",
      vmAgentIdentity: null,
      includeBrowserPolicy: false,
    } as const;
    expect(withSessionAgentContextForRoute(RESUME_PROMPT, sideRoute)).toBe(
      `${RESUME_PROMPT}\n\n${SIDE_CHAT_FOLLOW_UP_NOTE}`,
    );
    expect(withSessionAgentContextForRoute("Try it on Vulkan", sideRoute)).toBe("Try it on Vulkan");
    // A main chat's resume is its own work, and goes as written.
    expect(
      withSessionAgentContextForRoute(RESUME_PROMPT, { ...route, delivery: "every-turn" }),
    ).toBe(RESUME_PROMPT);
  });

  it("leads every message for providers without session instructions", () => {
    const sent = withSessionAgentContextForRoute("check mail", {
      ...route,
      delivery: undefined,
      includeBrowserPolicy: true,
    });
    expect(sent).toContain("You are Scout");
    expect(sent).toContain(T3_BROWSER_CONTROL_POLICY);
    expect(sent).toContain("<vm_agent_user_message>\ncheck mail\n</vm_agent_user_message>");
  });

  it("sends the message alone once a session started with the same context", () => {
    recordSessionAgentContextDelivered(threadId, agentContext ?? undefined);
    expect(
      withSessionAgentContextForRoute("check mail", { ...route, delivery: "session-start" }),
    ).toBe("check mail");
  });

  it("repeats the context on the message after the agent changed mid-session", () => {
    recordSessionAgentContextDelivered(
      threadId,
      sessionAgentContextFor({
        isSideChat: false,
        vmAgentIdentity: { name: "Old", purpose: "" },
      }) ?? undefined,
    );
    const sent = withSessionAgentContextForRoute("check mail", {
      ...route,
      delivery: "session-start",
    });
    expect(sent).toContain("You are Scout");
    expect(sent).not.toContain(T3_BROWSER_CONTROL_POLICY);
  });

  it("trusts adapters that send the context with every turn", () => {
    expect(
      withSessionAgentContextForRoute("check mail", { ...route, delivery: "every-turn" }),
    ).toBe("check mail");
  });

  it("still gives an empty turn its context as text", () => {
    expect(
      withSessionAgentContextForRoute(undefined, { ...route, delivery: "every-turn" }),
    ).toContain("You are Scout");
  });

  it("tells a promoted side chat the guard is lifted until its session restarts", () => {
    recordSessionAgentContextDelivered(
      threadId,
      sessionAgentContextFor({ isSideChat: true, vmAgentIdentity: null }) ?? undefined,
    );
    const promotedRoute = {
      ...route,
      context: null,
      vmAgentIdentity: null,
      delivery: "session-start",
    } as const;
    const sent = withSessionAgentContextForRoute("fix it", promotedRoute);
    expect(sent).toBe(`${PROMOTED_CHAT_AGENT_CONTEXT}\n\nfix it`);
    // The first promoted turn already carries the notice; it is not doubled.
    expect(withSessionAgentContextForRoute(sent, promotedRoute)).toBe(sent);
  });
});
