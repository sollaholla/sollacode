import {
  CheckpointRef,
  EventId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationCheckpointSummary,
  type OrchestrationMessage,
  type OrchestrationProposedPlan,
  type OrchestrationThreadActivity,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildOutgoingProviderHandoffContext,
  buildProviderHandoffTurnInput,
  buildProviderHandoffSummary,
  canOutgoingProviderGenerateHandoff,
  deriveProviderHandoffContinuity,
  isProviderNotice,
  isValidGeneratedProviderHandoffPrompt,
  PROVIDER_HANDOFF_MAX_SERIALIZED_CHARS,
  PROVIDER_HANDOFF_TURN_MAX_SERIALIZED_CHARS,
  providerHandoffTurnRequest,
  shortenProviderHandoffTurn,
} from "./ProviderHandoff.ts";
import { DEEPCODE_PROGRESS_TIMEOUT_MESSAGE } from "../provider/deepcodeProtocol.ts";

function message(index: number, text: string): OrchestrationMessage {
  return {
    id: MessageId.make(`message-${index}`),
    role: index % 2 === 0 ? "user" : "assistant",
    text,
    turnId: null,
    streaming: false,
    createdAt: `2026-01-01T00:00:${String(index).padStart(2, "0")}.000Z`,
    updatedAt: `2026-01-01T00:00:${String(index).padStart(2, "0")}.000Z`,
  };
}

describe("deriveProviderHandoffContinuity", () => {
  it("looks past the refusal that caused the handoff", () => {
    // Live 2026-09-02: the outgoing provider's last two messages were both
    // notices, so the digest reported an error string as the work in flight
    // and never named the half-finished change the thread was actually on.
    const messages = [
      message(0, "Fix the recovery ladder."),
      message(1, "Assessed recovery behavior. I am adding the regressions now."),
      // Odd indices are the assistant in this fixture: both notices are the
      // outgoing provider talking, not the user.
      message(3, "Too many concurrent requests"),
      message(
        5,
        "Our systems have detected unusual activity coming from your system. Please try again later.",
      ),
    ];

    expect(deriveProviderHandoffContinuity(messages)).toEqual({
      immediateRequirement: "Fix the recovery ladder.",
      inProgressWork: "Assessed recovery behavior. I am adding the regressions now.",
    });
  });

  it("says nothing rather than pass a refusal off as work", () => {
    const messages = [
      message(0, "Fix the recovery ladder."),
      message(1, "You've reached your usage limit."),
    ];

    expect(deriveProviderHandoffContinuity(messages).inProgressWork).toBe(null);
  });

  it("recognises a provider notice without swallowing real work", () => {
    for (const notice of [
      "Too many concurrent requests",
      "Our systems have detected unusual activity coming from your system.",
      "Please try again later.",
      "You are being rate limited.",
      DEEPCODE_PROGRESS_TIMEOUT_MESSAGE,
      "   ",
    ]) {
      expect(isProviderNotice(notice)).toBe(true);
    }
    for (const work of [
      "I am tracing visualViewport and scroll ownership now.",
      "The suite is green; I am writing the changelog entry.",
      "Rate limiting the retry loop is the next change I will make.",
    ]) {
      expect(isProviderNotice(work)).toBe(false);
    }
  });
});

describe("buildProviderHandoffSummary", () => {
  it("calls out the latest user requirement and active assistant work", () => {
    const messages = [
      message(0, "Keep the mobile composer anchored."),
      message(1, "I am tracing visualViewport and scroll ownership now."),
    ];

    expect(deriveProviderHandoffContinuity(messages)).toEqual({
      immediateRequirement: "Keep the mobile composer anchored.",
      inProgressWork: "I am tracing visualViewport and scroll ownership now.",
    });

    const decoded = JSON.parse(
      buildProviderHandoffSummary({
        threadId: ThreadId.make("thread-continuity"),
        threadTitle: "Mobile composer",
        messages,
        from: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
        },
        to: {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.6",
          },
        },
        reason: "manual_provider_switch",
        generatedAt: "2026-01-01T00:01:00.000Z",
      }),
    ) as {
      continuity?: { immediateRequirement?: string; inProgressWork?: string };
    };

    expect(decoded.continuity).toEqual({
      immediateRequirement: "Keep the mobile composer anchored.",
      inProgressWork: "I am tracing visualViewport and scroll ownership now.",
    });
  });

  it("names the history tool only for a target that mounts the t3-code MCP server", () => {
    // Live 2026-09-10: a Deep Code handoff named
    // mcp__t3-code__thread_history_query even though the Deep Code adapter
    // never mounts the server, so the model stalled on a tool it could not call
    // instead of working from the digest and the workspace.
    const messages = [message(0, "Keep the mobile composer anchored.")];
    const instructionFor = (driver: string): string => {
      const decoded = JSON.parse(
        buildProviderHandoffSummary({
          threadId: ThreadId.make("thread-handoff-tool"),
          threadTitle: "Handoff tool",
          messages,
          from: {
            instanceId: ProviderInstanceId.make("codex"),
            driver: ProviderDriverKind.make("codex"),
          },
          to: {
            instanceId: ProviderInstanceId.make(driver),
            driver: ProviderDriverKind.make(driver),
            modelSelection: {
              instanceId: ProviderInstanceId.make(driver),
              model: "test-model",
            },
          },
          reason: "manual_provider_switch",
          generatedAt: "2026-01-01T00:01:00.000Z",
        }),
      ) as { instruction: string };
      return decoded.instruction;
    };

    expect(instructionFor("codex")).toContain("mcp__t3-code__thread_history_query");

    const deepcode = instructionFor("deepcode");
    expect(deepcode).not.toContain("mcp__t3-code__thread_history_query");
    expect(deepcode).toContain("workspace is the record you can inspect");
    expect(deepcode).toContain("do not report yourself blocked");
    expect(deepcode).not.toContain("Do not repeat completed work");
  });

  it("lists the person's requests the excerpt left out, starting with the opening one", () => {
    // Reported 2026-11-18: on long threads an incoming model finished the
    // newest ask and stopped, never looking for the goal or earlier asks.
    const messages: Array<OrchestrationMessage> = [
      message(0, "Build the release pipeline for Mac, Windows and Android."),
      ...Array.from({ length: 59 }, (_, offset) => {
        const index = offset + 1;
        return message(index, index % 2 === 0 ? `Also handle case ${index}.` : `Done ${index}.`);
      }),
    ];
    // An app-authored continuation is not the person asking for anything.
    messages[2] = { ...messages[2]!, text: "Continue.", inputOrigin: "agent-loop" };
    const decoded = JSON.parse(
      buildProviderHandoffSummary({
        threadId: ThreadId.make("thread-1"),
        threadTitle: "Long thread",
        messages,
        from: {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
        },
        to: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-sonnet",
          },
        },
        reason: "manual_provider_switch",
        generatedAt: "2026-01-01T00:01:00.000Z",
      }),
    ) as {
      instruction: string;
      requestsBeforeExcerpt: {
        total: number;
        notListed: number;
        requests: ReadonlyArray<{ id: string; text: string }>;
      };
      history: { messages: ReadonlyArray<{ id: string }> };
    };

    expect(decoded.history.messages[0]?.id).toBe("message-36");
    const earlier = decoded.requestsBeforeExcerpt;
    // message-0 plus the even messages 4..34 (message-2 is the app's own).
    expect(earlier.total).toBe(17);
    expect(earlier.notListed).toBe(0);
    expect(earlier.requests[0]).toMatchObject({
      id: "message-0",
      text: "Build the release pipeline for Mac, Windows and Android.",
    });
    expect(earlier.requests.map((request) => request.id)).not.toContain("message-2");
    expect(earlier.requests.at(-1)?.id).toBe("message-34");
    expect(decoded.instruction).toContain("requestsBeforeExcerpt");
    expect(decoded.instruction).toContain("Keep outstanding requests and constraints in scope.");
  });

  it("always emits valid JSON within the hard serialized cap", () => {
    const messages = Array.from({ length: 50 }, (_, index) =>
      message(index, `${"\u0000".repeat(2_500)}-${index}`),
    );
    const serialized = buildProviderHandoffSummary({
      threadId: ThreadId.make("thread-1"),
      threadTitle: "Long context",
      messages,
      from: {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
      },
      to: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driver: ProviderDriverKind.make("claudeAgent"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet",
        },
      },
      reason: "rate_limit_reached",
      generatedAt: "2026-01-01T00:01:00.000Z",
    });

    expect(serialized.length).toBeLessThanOrEqual(PROVIDER_HANDOFF_MAX_SERIALIZED_CHARS);
    const decoded = JSON.parse(serialized) as {
      kind: string;
      history: {
        includedMessages: number;
        omittedMessages: number;
        messages: ReadonlyArray<{ id: string }>;
      };
    };
    expect(decoded.kind).toBe("t3.provider-handoff");
    expect(decoded.history.includedMessages).toBe(decoded.history.messages.length);
    expect(decoded.history.includedMessages + decoded.history.omittedMessages).toBe(50);
    expect(decoded.history.messages.at(-1)?.id).toBe("message-49");
  });

  it("wraps the bounded summary and current request in one valid JSON handoff turn", () => {
    const summary = buildProviderHandoffSummary({
      threadId: ThreadId.make("thread-existing"),
      threadTitle: "Existing thread",
      messages: [message(1, "Earlier context")],
      from: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driver: ProviderDriverKind.make("claudeAgent"),
      },
      to: {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        },
      },
      reason: "manual_provider_switch",
      generatedAt: "2026-01-01T00:01:00.000Z",
    });

    const decoded = JSON.parse(
      buildProviderHandoffTurnInput({
        summary,
        currentRequest: "Continue with Codex.",
      }),
    ) as {
      kind: string;
      context: { kind: string; handoff: { reason: string } };
      currentRequest: string;
    };

    expect(decoded.kind).toBe("t3.provider-handoff-turn");
    expect(decoded.context.kind).toBe("t3.provider-handoff");
    expect(decoded.context.handoff.reason).toBe("manual_provider_switch");
    expect(decoded.currentRequest).toBe("Continue with Codex.");
  });

  it("keeps the complete handoff turn inside the provider input limit", () => {
    const summary = buildProviderHandoffSummary({
      threadId: ThreadId.make("thread-large-request"),
      threadTitle: "Large request",
      messages: [message(1, "Earlier context")],
      from: {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
      },
      to: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driver: ProviderDriverKind.make("claudeAgent"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus",
        },
      },
      reason: "manual_provider_switch",
      generatedAt: "2026-01-01T00:01:00.000Z",
    });

    const serialized = buildProviderHandoffTurnInput({
      summary,
      // Control characters expand sixfold when JSON encoded, so a source-text
      // slice alone cannot prove the serialized contract is respected.
      currentRequest: "\u0000".repeat(PROVIDER_HANDOFF_TURN_MAX_SERIALIZED_CHARS),
    });
    const decoded = JSON.parse(serialized) as { currentRequest: string };

    expect(serialized.length).toBeLessThanOrEqual(PROVIDER_HANDOFF_TURN_MAX_SERIALIZED_CHARS);
    expect(decoded.currentRequest).toContain("Request truncated for provider transport");
  });

  it("unwraps a persisted handoff turn instead of nesting it again", () => {
    const summary = buildProviderHandoffSummary({
      threadId: ThreadId.make("thread-retried-switch"),
      threadTitle: "Retried switch",
      messages: [],
      from: {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
      },
      to: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driver: ProviderDriverKind.make("claudeAgent"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus",
        },
      },
      reason: "manual_provider_switch",
      generatedAt: "2026-01-01T00:01:00.000Z",
    });
    const previousEnvelope = buildProviderHandoffTurnInput({
      summary,
      currentRequest: "Please proceed with Claude.",
    });
    const retried = JSON.parse(
      buildProviderHandoffTurnInput({ summary, currentRequest: previousEnvelope }),
    ) as { currentRequest: string };

    expect(retried.currentRequest).toBe("Please proceed with Claude.");
  });

  it("embeds a valid outgoing-provider-authored handoff prompt while staying within the hard serialized cap", () => {
    const generatedPrompt = [
      "## Mission & Requirements Checklist",
      "- [DONE] Added transient 401 retry helper in src/provider/antigravityAcp.ts",
      "- [REMAINING] Run targeted adapter tests and commit.",
      "",
      "## Immediate Next Action",
      "Run `pnpm exec vp test run apps/server/src/provider/Layers/AntigravityAdapter.test.ts`.",
    ].join("\n");

    const serialized = buildProviderHandoffSummary({
      threadId: ThreadId.make("thread-authored"),
      threadTitle: "Auth retry",
      messages: [
        message(0, "Handle 401 errors gracefully."),
        message(1, "Implemented backoff helper and adapter wiring."),
      ],
      from: {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
      },
      to: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driver: ProviderDriverKind.make("claudeAgent"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-6",
        },
      },
      reason: "manual_provider_switch",
      generatedAt: "2026-01-01T00:01:00.000Z",
      generatedHandoff: {
        prompt: generatedPrompt,
        authoredByModel: "gpt-5.4",
      },
    });

    expect(serialized.length).toBeLessThanOrEqual(PROVIDER_HANDOFF_MAX_SERIALIZED_CHARS);
    const decoded = JSON.parse(serialized) as {
      instruction: string;
      authoredHandoff?: {
        authoredBy: { instanceId: string; driver: string; model: string };
        prompt: string;
      };
      history: { includedMessages: number };
    };

    expect(decoded.instruction).toContain("authoredHandoff.prompt");
    expect(decoded.authoredHandoff).toEqual({
      authoredBy: {
        instanceId: "codex",
        driver: "codex",
        model: "gpt-5.4",
      },
      prompt: generatedPrompt,
    });
    expect(decoded.history.includedMessages).toBe(2);

    // Control-character-heavy authored handoff still fits under the hard serialized cap.
    const pathological = buildProviderHandoffSummary({
      threadId: ThreadId.make("thread-authored-heavy"),
      threadTitle: "Heavy",
      messages: [message(0, "Do work")],
      from: {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
      },
      to: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driver: ProviderDriverKind.make("claudeAgent"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-6",
        },
      },
      reason: "manual_provider_switch",
      generatedAt: "2026-01-01T00:01:00.000Z",
      generatedHandoff: {
        prompt: `## Mission\n${"\u0000".repeat(10_000)}`,
        authoredByModel: "gpt-5.4",
      },
    });
    expect(pathological.length).toBeLessThanOrEqual(PROVIDER_HANDOFF_MAX_SERIALIZED_CHARS);
    expect(() => JSON.parse(pathological)).not.toThrow();
  });

  it("ignores invalid or refusal-shaped generated handoff prompts and preserves exact deterministic fallback", () => {
    const baseInput = {
      threadId: ThreadId.make("thread-fallback"),
      threadTitle: "Fallback",
      messages: [message(0, "Fix scroll."), message(1, "Working on ScrollView.")],
      from: {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
      },
      to: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driver: ProviderDriverKind.make("claudeAgent"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-6",
        },
      },
      reason: "manual_provider_switch",
      generatedAt: "2026-01-01T00:01:00.000Z",
    };

    const deterministic = buildProviderHandoffSummary(baseInput);
    const withShortRefusal = buildProviderHandoffSummary({
      ...baseInput,
      generatedHandoff: {
        prompt: "You've reached your usage limit. Please try again later.",
        authoredByModel: "gpt-5.4",
      },
    });

    expect(withShortRefusal).toBe(deterministic);
    expect(JSON.parse(withShortRefusal)).not.toHaveProperty("authoredHandoff");
  });
});

function makeProviderSnapshot(overrides?: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    // Intentionally omit `availability` by default to match production snapshots
    // built by `buildServerProvider` (Codex, Claude, Cursor, Grok, OpenCode).
    models: [],
    slashCommands: [],
    skills: [],
    runtimeCapabilities: {
      taskStop: true,
      threadRollback: false,
      threadFork: false,
      textGeneration: true,
      modelSwitchRequiresNewThread: false,
    },
    ...overrides,
  };
}

describe("shortenProviderHandoffTurn", () => {
  const codex = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
  };
  const handoff = (messages: ReadonlyArray<OrchestrationMessage>) =>
    buildProviderHandoffTurnInput({
      summary: buildProviderHandoffSummary({
        threadId: ThreadId.make("thread-short"),
        threadTitle: "Export page",
        messages,
        from: codex,
        to: { ...codex, modelSelection: { instanceId: codex.instanceId, model: "model" } },
        reason: "manual_model_switch",
        generatedAt: "2026-01-01T00:00:00.000Z",
      }),
      currentRequest: "Now make it blue",
    });
  const long = Array.from({ length: 40 }, (_, index) =>
    message(index, `Message ${index}. ${"detail ".repeat(200)}`),
  );

  it("keeps the opening request, the newest messages and a count of the rest", () => {
    const full = handoff(long);
    const short = shortenProviderHandoffTurn(full);
    expect(full.length).toBeGreaterThan(20_000);
    expect(short.length).toBeLessThan(4_000);
    expect(providerHandoffTurnRequest(short)).toBe("Now make it blue");

    const { context } = JSON.parse(short);
    expect(context.openingRequest.text).toMatch(/^Message 0\./u);
    expect(context.history.messages.at(-1).text).toMatch(/^Message 39\./u);
    expect(context.history.messages.at(-1).truncated).toBe(true);
    expect(context.history.omittedMessages + context.history.messages.length).toBe(long.length);
    expect(context.instruction).toContain("thread_history_query");
  });

  it("keeps a short thread whole, and leaves other text as it is", () => {
    const { context } = JSON.parse(
      shortenProviderHandoffTurn(
        handoff([message(0, "Build the export page"), message(1, "Built.")]),
      ),
    );
    expect(context.openingRequest).toBeUndefined();
    expect(context.history).toEqual({
      omittedMessages: 0,
      messages: [
        { role: "user", text: "Build the export page" },
        { role: "assistant", text: "Built." },
      ],
    });

    const full = handoff(long);
    expect(shortenProviderHandoffTurn(`Before\n\n${full}\n\nAfter`)).toBe(
      `Before\n\n${shortenProviderHandoffTurn(full)}\n\nAfter`,
    );
    for (const text of ["Now make it blue", '{"version":1}', full.slice(0, -1)]) {
      expect(shortenProviderHandoffTurn(text)).toBe(text);
    }
  });
});

describe("canOutgoingProviderGenerateHandoff", () => {
  const nowEpochMs = Date.parse("2026-01-01T12:00:00.000Z");

  it("allows a healthy outgoing provider with history and remaining quota", () => {
    const result = canOutgoingProviderGenerateHandoff({
      provider: makeProviderSnapshot({
        accountUsage: {
          rateLimits: {
            limitId: "codex",
            primary: {
              usedPercent: 45,
              windowDurationMins: 10_080,
              resetsAt: "2026-01-07T00:00:00.000Z",
            },
          },
        },
        accountUsageReportedAt: "2026-01-01T11:55:00.000Z",
      }),
      capabilities: { textGeneration: true },
      outgoingModel: "gpt-5.4",
      messages: [message(0, "Ship the fix"), message(1, "Updated src/app.ts")],
      nowEpochMs,
    });
    expect(result).toEqual({ eligible: true });
  });

  it("rejects an outgoing provider whose active usage window is exhausted (0% left)", () => {
    const codexExhausted = canOutgoingProviderGenerateHandoff({
      provider: makeProviderSnapshot({
        accountUsage: {
          rateLimits: {
            limitId: "codex",
            primary: {
              usedPercent: 100,
              windowDurationMins: 10_080,
              resetsAt: "2026-01-07T00:00:00.000Z",
            },
          },
        },
        accountUsageReportedAt: "2026-01-01T11:55:00.000Z",
      }),
      capabilities: { textGeneration: true },
      outgoingModel: "gpt-5.4",
      messages: [message(0, "Ship the fix")],
      nowEpochMs,
    });
    expect(codexExhausted).toEqual({ eligible: false, reason: "provider_out_of_usage" });

    // Once the exhausted window has already reset in the past, generation is eligible again.
    const afterReset = canOutgoingProviderGenerateHandoff({
      provider: makeProviderSnapshot({
        accountUsage: {
          rateLimits: {
            limitId: "codex",
            primary: {
              usedPercent: 100,
              windowDurationMins: 10_080,
              resetsAt: "2026-01-01T10:00:00.000Z",
            },
          },
        },
        accountUsageReportedAt: "2026-01-01T09:55:00.000Z",
      }),
      capabilities: { textGeneration: true },
      outgoingModel: "gpt-5.4",
      messages: [message(0, "Ship the fix")],
      nowEpochMs,
    });
    expect(afterReset).toEqual({ eligible: true });

    const codexSpendControlReached = canOutgoingProviderGenerateHandoff({
      provider: makeProviderSnapshot({
        accountUsage: {
          rateLimits: {
            limitId: "codex",
            spendControlReached: true,
            primary: {
              usedPercent: 80,
              windowDurationMins: 10_080,
              resetsAt: "2026-01-07T00:00:00.000Z",
            },
          },
        },
        accountUsageReportedAt: "2026-01-01T11:55:00.000Z",
      }),
      capabilities: { textGeneration: true },
      outgoingModel: "gpt-5.4",
      messages: [message(0, "Ship the fix")],
      nowEpochMs,
    });
    expect(codexSpendControlReached).toEqual({
      eligible: false,
      reason: "provider_out_of_usage",
    });
  });

  it("rejects model-scoped quota exhaustion for Claude and Antigravity while allowing unaffected models", () => {
    const claudeOpusExhausted = makeProviderSnapshot({
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      accountUsage: {
        rate_limits: {
          seven_day_opus: {
            utilization: 100,
            resets_at: "2026-01-07T00:00:00.000Z",
          },
          seven_day_sonnet: {
            utilization: 20,
            resets_at: "2026-01-07T00:00:00.000Z",
          },
        },
      },
    });
    expect(
      canOutgoingProviderGenerateHandoff({
        provider: claudeOpusExhausted,
        capabilities: { textGeneration: true },
        outgoingModel: "claude-opus-4-6",
        messages: [message(0, "Continue")],
        nowEpochMs,
      }),
    ).toEqual({ eligible: false, reason: "provider_out_of_usage" });
    expect(
      canOutgoingProviderGenerateHandoff({
        provider: claudeOpusExhausted,
        capabilities: { textGeneration: true },
        outgoingModel: "claude-sonnet-4-6",
        messages: [message(0, "Continue")],
        nowEpochMs,
      }),
    ).toEqual({ eligible: true });
  });

  it("rejects unsupported textGeneration, unavailable, unauthenticated, session errors, or latest assistant refusals", () => {
    expect(
      canOutgoingProviderGenerateHandoff({
        provider: makeProviderSnapshot({ availability: "unavailable" }),
        capabilities: { textGeneration: true },
        outgoingModel: "gpt-5.4",
        messages: [message(0, "Work")],
        nowEpochMs,
      }),
    ).toEqual({ eligible: false, reason: "provider_unavailable" });

    expect(
      canOutgoingProviderGenerateHandoff({
        provider: makeProviderSnapshot(),
        capabilities: { textGeneration: false },
        outgoingModel: "gpt-5.4",
        messages: [message(0, "Work")],
        nowEpochMs,
      }),
    ).toEqual({ eligible: false, reason: "text_generation_unsupported" });

    expect(
      canOutgoingProviderGenerateHandoff({
        provider: makeProviderSnapshot({ auth: { status: "unauthenticated" } }),
        capabilities: { textGeneration: true },
        outgoingModel: "gpt-5.4",
        messages: [message(0, "Work")],
        nowEpochMs,
      }),
    ).toEqual({ eligible: false, reason: "provider_unauthenticated" });

    expect(
      canOutgoingProviderGenerateHandoff({
        provider: makeProviderSnapshot(),
        capabilities: { textGeneration: true },
        outgoingModel: "gpt-5.4",
        messages: [message(0, "Work")],
        sessionLastError: "RESOURCE_EXHAUSTED (code 429): Check account quota",
        nowEpochMs,
      }),
    ).toEqual({ eligible: false, reason: "session_blocked_error" });

    expect(
      canOutgoingProviderGenerateHandoff({
        provider: makeProviderSnapshot(),
        capabilities: { textGeneration: true },
        outgoingModel: "gpt-5.4",
        messages: [
          message(0, "Work"),
          message(1, "You've reached your usage limit. Please try again later."),
        ],
        nowEpochMs,
      }),
    ).toEqual({ eligible: false, reason: "latest_assistant_refusal" });
  });

  it("accepts a long engineering handoff prompt even when it legitimately mentions usage limits", () => {
    const longValidBriefing =
      "## Mission & Requirements Checklist\n" +
      "- [DONE] Detect outgoing provider usage limit exhaustion via `percentLeftForModel` and fall back to the deterministic digest.\n" +
      "- [REMAINING] Add reactor integration tests covering timeout, quota exhaustion, and normal provider-authored handoffs.\n\n" +
      "## Verified State\n" +
      "All unit tests in `ProviderHandoff.test.ts` pass. Next step is running `ProviderCommandReactor.test.ts`.\n" +
      "Additional detail on verification steps so the briefing exceeds the short refusal cap cleanly and remains clearly substantive.";
    expect(isValidGeneratedProviderHandoffPrompt(longValidBriefing)).toBe(true);

    // Concise (<= 400 char) prose/handoff discussing rate limits, quota, or 429 must NOT be rejected.
    const shortProse =
      "Updated the 429 retry backoff in client.ts and added quota window parsing for rate limit handling; 12 tests pass.";
    expect(isValidGeneratedProviderHandoffPrompt(shortProse)).toBe(true);
    expect(
      canOutgoingProviderGenerateHandoff({
        provider: makeProviderSnapshot(),
        capabilities: { textGeneration: true },
        outgoingModel: "gpt-5.4",
        messages: [message(0, "Work on retry handling"), message(1, shortProse)],
        nowEpochMs,
      }),
    ).toEqual({ eligible: true });

    // Synthetic-only history has nothing substantive to hand off.
    expect(
      canOutgoingProviderGenerateHandoff({
        provider: makeProviderSnapshot(),
        capabilities: { textGeneration: true },
        outgoingModel: "gpt-5.4",
        messages: [{ ...message(0, "Continue."), inputOrigin: "agent-loop" }],
        nowEpochMs,
      }),
    ).toEqual({ eligible: false, reason: "no_history" });
  });
});

describe("buildOutgoingProviderHandoffContext", () => {
  it("promotes the opening user request into earlierRequests when <= 36 long messages trim recentTranscript for size", () => {
    const messages: Array<OrchestrationMessage> = [
      message(0, "Opening mission: build the streaming handoff pipeline."),
      ...Array.from({ length: 20 }, (_, offset) =>
        message(offset + 1, `${"x".repeat(1_800)} turn-${offset + 1}`),
      ),
    ];

    const context = buildOutgoingProviderHandoffContext({ messages });
    expect(context.recentTranscript).not.toContain("Opening mission:");
    expect(context.earlierRequests).toContain(
      "Opening mission: build the streaming handoff pipeline.",
    );
    expect(context.recentTranscript).toContain("turn-20");
  });

  it("preserves open background tasks and checkpoints ahead of verbose activity logs when trimming workEvidence", () => {
    const activities: Array<OrchestrationThreadActivity> = [
      {
        id: EventId.make("act-task-start"),
        tone: "info",
        kind: "task.started",
        summary: "Background build",
        payload: { taskId: "bg-build-1", taskType: "command" },
        turnId: TurnId.make("turn-1"),
        createdAt: "2026-01-01T00:01:00.000Z",
      },
      ...Array.from({ length: 20 }, (_, index) => ({
        id: EventId.make(`act-tool-${index}`),
        tone: "tool" as const,
        kind: "tool.completed",
        summary: `Ran step ${index} ${"s".repeat(180)}`,
        payload: { detail: `Detail ${index} ${"d".repeat(220)}` },
        turnId: TurnId.make("turn-1"),
        createdAt: `2026-01-01T00:02:${String(index).padStart(2, "0")}.000Z`,
      })),
    ];
    const checkpoints: ReadonlyArray<OrchestrationCheckpointSummary> = [
      {
        turnId: TurnId.make("turn-1"),
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.make("refs/t3/checkpoints/thread-1/turn/1"),
        status: "ready",
        files: [{ path: "src/critical.ts", kind: "modified", additions: 50, deletions: 2 }],
        assistantMessageId: MessageId.make("message-1"),
        completedAt: "2026-01-01T00:01:30.000Z",
      },
    ];

    const context = buildOutgoingProviderHandoffContext({
      messages: [message(0, "Ship it")],
      activities,
      checkpoints,
    });
    expect(context.workEvidence).toContain("Open background tasks (1): bg-build-1");
    expect(context.workEvidence).toContain("src/critical.ts (+50/-2)");
  });
  it("captures earlier requests, filtered recent transcript, task steps, plan, checkpoints, and notable activities", () => {
    const messages: Array<OrchestrationMessage> = [
      message(0, "Build the release workflow for desktop and mobile."),
      ...Array.from({ length: 40 }, (_, offset) =>
        message(offset + 1, offset % 2 === 0 ? `Progress update ${offset}` : `Follow-up ${offset}`),
      ),
    ];
    const activities: ReadonlyArray<OrchestrationThreadActivity> = [
      {
        id: EventId.make("act-plan"),
        tone: "info",
        kind: "turn.plan.updated",
        summary: "Plan updated",
        payload: {
          plan: [
            { step: "Add handoff prompt generator", status: "completed" },
            { step: "Wire reactor fallback", status: "inProgress" },
          ],
        },
        turnId: TurnId.make("turn-1"),
        createdAt: "2026-01-01T00:05:00.000Z",
      },
      {
        id: EventId.make("act-tool"),
        tone: "tool",
        kind: "tool.completed",
        summary: "Ran vitest suite",
        payload: { detail: "42 passed" },
        turnId: TurnId.make("turn-1"),
        createdAt: "2026-01-01T00:05:01.000Z",
      },
    ];
    const checkpoints: ReadonlyArray<OrchestrationCheckpointSummary> = [
      {
        turnId: TurnId.make("turn-1"),
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.make("refs/t3/checkpoints/thread-1/turn/1"),
        status: "ready",
        files: [
          {
            path: "apps/server/src/orchestration/ProviderHandoff.ts",
            kind: "modified",
            additions: 80,
            deletions: 4,
          },
        ],
        assistantMessageId: MessageId.make("message-1"),
        completedAt: "2026-01-01T00:05:02.000Z",
      },
    ];
    const proposedPlans: ReadonlyArray<OrchestrationProposedPlan> = [
      {
        id: "plan-1",
        turnId: TurnId.make("turn-1"),
        planMarkdown: "# Release Plan\n- Step 1\n- Step 2",
        implementedAt: null,
        implementationThreadId: null,
        closedAt: null,
        createdAt: "2026-01-01T00:04:00.000Z",
        updatedAt: "2026-01-01T00:04:00.000Z",
      },
    ];

    const context = buildOutgoingProviderHandoffContext({
      messages,
      activities,
      checkpoints,
      proposedPlans,
    });

    expect(context.earlierRequests).toContain("Build the release workflow for desktop and mobile.");
    expect(context.recentTranscript).toContain("Progress update 38");
    expect(context.currentPlanSteps).toEqual([
      { step: "Add handoff prompt generator", status: "completed" },
      { step: "Wire reactor fallback", status: "inProgress" },
    ]);
    expect(context.proposedPlanMarkdown).toContain("# Release Plan");
    expect(context.workEvidence).toContain("ProviderHandoff.ts (+80/-4)");
    expect(context.workEvidence).toContain("[tool.completed] Ran vitest suite: 42 passed");
  });
});
