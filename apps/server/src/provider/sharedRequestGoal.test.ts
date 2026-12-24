import { MessageId } from "@t3tools/contracts";
import { AGENT_CONTINUE_PROMPT, AGENT_CONTINUE_PROMPT_WITH_RULES } from "@t3tools/shared/agentMode";
import { RESUME_PROMPT } from "@t3tools/shared/resumePrompt";
import { SHARED_BACKEND_UPDATE } from "@t3tools/shared/settingsPrompt";
import { assert, describe, it } from "@effect/vitest";

import { PROVIDER_MESSAGE_TEXT_SAMPLE_CHARS } from "../orchestration/Layers/ProviderCommandReactor.logic.ts";
import { buildProviderHandoffTurnInput } from "../orchestration/ProviderHandoff.ts";
import { builderInterruptedLead, sharedReplyMissingLead } from "./Errors.ts";
import { readSharedMessage } from "./sharedRequestGoal.ts";
import { withSideChatAgentContext } from "./sideChatContext.ts";

const hostTools = (text: string) => `${text}\n\n[Solla host tools]\nNever run the export twice.`;
const inSideChat = (text: string) => withSideChatAgentContext(text);

describe("readSharedMessage", () => {
  it.each([
    AGENT_CONTINUE_PROMPT,
    AGENT_CONTINUE_PROMPT_WITH_RULES,
    RESUME_PROMPT,
    SHARED_BACKEND_UPDATE,
    `${sharedReplyMissingLead} Continue this item in the existing checkout.`,
    `${builderInterruptedLead} Continue this item in the existing checkout.`,
    "Continue",
    "please keep going.",
  ])("treats %j as carrying on", (input) => {
    assert.equal(readSharedMessage({ input, messageText: input }).role, "continue");
  });

  it.each(["yes", "No, use the blue one", "Go ahead with the second option", ""])(
    "treats %j as an answer to the work before it",
    (input) => {
      assert.deepEqual(readSharedMessage({ input, messageText: input }), {
        role: "reply",
        text: input,
      });
    },
  );

  it.each(["texting-enabled:agent-1:flip-1", "texting-disabled:agent-1:flip-2"])(
    "keeps the goal when texting is toggled (%s)",
    (messageId) => {
      const input = "The user changed texting (Messages) for you.";
      assert.equal(
        readSharedMessage({ input, messageText: input, messageId: MessageId.make(messageId) }).role,
        "reply",
      );
      // Only the id says so: the same words from a person are a request.
      assert.equal(readSharedMessage({ input, messageText: input }).role, "goal");
    },
  );

  it.each([
    "Fix the export page",
    "Continue the migration to the new store, then remove the old one and update every caller of it",
    "Yes\nNow rename the settings page",
    "Note the difference between the two exports",
  ])("treats %j as a goal", (input) => {
    assert.deepEqual(readSharedMessage({ input, messageText: input }), {
      role: "goal",
      text: input,
    });
  });

  it("takes the message as written, not what Solla wrapped around it", () => {
    const messageText = "Fix the export page";
    assert.deepEqual(
      readSharedMessage({ input: hostTools(inSideChat(messageText)), messageText }),
      {
        role: "goal",
        text: messageText,
      },
    );
  });

  it.each([
    ["plain", (text: string) => text],
    ["in a side chat", inSideChat],
    ["with host tools", hostTools],
    ["both", (text: string) => hostTools(inSideChat(text))],
  ])("keeps the end of a message longer than its sample (%s)", (_name, wrap) => {
    const whole = `Fix the export page.\n${"Details. ".repeat(900)}\nNever change the file format.`;
    const { role, text } = readSharedMessage({
      input: wrap(whole),
      messageText: whole.slice(0, PROVIDER_MESSAGE_TEXT_SAMPLE_CHARS),
    });
    assert.equal(role, "goal");
    assert.equal(text, whole);
  });

  it("finds the request inside a handoff, wrapped or not", () => {
    const handoff = buildProviderHandoffTurnInput({
      summary: '{"note":"Earlier: fixed the import page."}',
      currentRequest: "Fix the export page",
    });
    for (const input of [handoff, inSideChat(handoff)]) {
      assert.deepEqual(readSharedMessage({ input }), {
        role: "goal",
        text: "Fix the export page",
      });
    }
  });
});
