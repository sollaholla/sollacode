import * as NodeCrypto from "node:crypto";

import type { ThreadId } from "@t3tools/contracts";

import type { McpProviderSessionConfig } from "../mcp/McpProviderSession.ts";
import {
  SOLLA_INITIALIZATION_CLOSE,
  SOLLA_INITIALIZATION_OPEN,
  sollaInitializationReference,
  sollaInitializationWithRef,
} from "../mcp/McpServerInstructions.ts";
import { briefMcpShellBridgeInstructions } from "../mcp/McpShellBridge.ts";

/**
 * How many messages later a text still counts as in the agent's view. Not every provider
 * says when it compacted, so the full text goes out again now and then regardless.
 */
export const REPEAT_FULL_TEXT_AFTER_MESSAGES = 18;

/** The chat's MCP session: its exact tool-client text, and what decides its set of tools. */
type ChatTools = Pick<McpProviderSessionConfig, "shellBridgeInstructions" | "capabilities">;

interface MessageParts {
  /** What the chat itself says, without the standing text Solla put after it. */
  readonly own: string;
  readonly introduction: string;
  readonly helper: string;
  readonly rest: string;
}

/**
 * Splits a message at the standing text the server attached. `helper` is this chat's exact
 * tool-client text, so nothing a person wrote or pasted can be mistaken for it.
 */
export function splitStandingText(message: string, helper: string | undefined): MessageParts {
  const helperAt = helper ? message.lastIndexOf(helper) : -1;
  const found = helper !== undefined && helperAt !== -1;
  const head = found ? message.slice(0, helperAt) : message;
  const introductionAt = head.trimEnd().endsWith(`\n${SOLLA_INITIALIZATION_CLOSE}`)
    ? head.lastIndexOf(`${SOLLA_INITIALIZATION_OPEN}\n`)
    : -1;
  return {
    own: introductionAt === -1 ? head : head.slice(0, introductionAt),
    introduction: introductionAt === -1 ? "" : head.slice(introductionAt),
    helper: found ? helper : "",
    rest: found ? message.slice(helperAt + helper.length) : "",
  };
}

const refOf = (text: string) =>
  NodeCrypto.createHash("sha256").update(text).digest("hex").slice(0, 8);

/**
 * The standing text one shared conversation already holds. Every chat's messages carry the
 * same Solla introduction and tool-client rules, and one conversation serves them all, so
 * only the first copy goes out in full. A text counts as held once the chat that carried it
 * was answered.
 */
export class SharedRepeatedText {
  private readonly held = new Map<
    string,
    { readonly carriers: Set<ThreadId>; readonly sentAt: number; confirmed: boolean }
  >();
  private messages = 0;

  /**
   * The message with every held text replaced by its short form, and the texts it still
   * carries in full. Pass one `inPrompt` set for all messages that share a prompt.
   */
  shorten(
    message: string,
    tools: ChatTools | undefined,
    inPrompt: Set<string> = new Set(),
  ): { readonly message: string; readonly carries: ReadonlyArray<string> } {
    const parts = splitStandingText(message, tools?.shellBridgeInstructions);
    const carries: string[] = [];
    const isHeld = (ref: string) => {
      const entry = this.held.get(ref);
      const inView =
        entry?.confirmed === true && this.messages - entry.sentAt < REPEAT_FULL_TEXT_AFTER_MESSAGES;
      if (inView || inPrompt.has(ref)) return true;
      inPrompt.add(ref);
      carries.push(ref);
      return false;
    };

    let { introduction, helper: client } = parts;
    if (introduction) {
      const text = introduction.trimEnd();
      const ref = refOf(text);
      const held = isHeld(ref);
      // An introduction also has the agent fetch the chat's tool list.
      const sameTools = isHeld(refOf(`tools:${[...(tools?.capabilities ?? [])].sort().join()}`));
      introduction = `${
        held ? sollaInitializationReference(ref, sameTools) : sollaInitializationWithRef(text, ref)
      }${introduction.slice(text.length)}`;
    }
    const brief = client ? briefMcpShellBridgeInstructions(client) : undefined;
    if (brief && isHeld(refOf(brief.rules))) client = brief.text;
    return { message: `${parts.own}${introduction}${client}${parts.rest}`, carries };
  }

  /** Records that the provider accepted a message from `chatId`. */
  sent(chatId: ThreadId, carries: ReadonlyArray<string>): void {
    this.messages += 1;
    for (const ref of carries) {
      const entry = this.held.get(ref);
      if (entry && !entry.confirmed) entry.carriers.add(chatId);
      else {
        this.held.set(ref, {
          carriers: new Set([chatId]),
          sentAt: this.messages,
          confirmed: false,
        });
      }
    }
  }

  /** The agent answered `chatId`, so it has read what that chat's messages carried. */
  confirm(chatId: ThreadId): void {
    for (const entry of this.held.values()) {
      if (entry.carriers.has(chatId)) entry.confirmed = true;
    }
  }

  forget(): void {
    this.held.clear();
  }
}
