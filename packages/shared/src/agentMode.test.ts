import { describe, expect, it } from "vite-plus/test";

import {
  AGENT_CONTINUE_PROMPT_WITH_RULES,
  AGENT_MODE_RULES,
  appendAgentStreamText,
  consumeAgentStopStreamDelta,
  containsAgentStopToken,
  emittedAgentStop,
  extractAgentStopSignoff,
  INITIAL_AGENT_STOP_STREAM_STATE,
  isProviderAuthenticationFailure,
  isTerminalProviderRefusal,
  sessionNeedsProviderReset,
  shouldAgentContinueAfterReply,
  stripAgentStopToken,
} from "./agentMode.ts";

describe("AGENT_CONTINUE_PROMPT", () => {
  it("allows a clean stop while a configured scheduled task owns the remaining work", () => {
    for (const rules of [AGENT_MODE_RULES, AGENT_CONTINUE_PROMPT_WITH_RULES]) {
      expect(rules).toContain("active scheduled task");
      expect(rules).toContain("start a fresh turn");
      expect(rules).toContain("instead of sending repeated waiting updates");
    }
  });

  it("keeps working while the person holds a browser tab the agent is using", () => {
    expect(AGENT_MODE_RULES).toContain(
      "The person taking over a browser tab you are working in is not a reason to stop",
    );
  });

  it("stops the loop when the account is out of usage credits", () => {
    // The loop kept nudging, and every unanswered nudge stayed in the request.
    const refusal =
      "You're out of usage credits. Switch to another model, or manage your usage limits.";
    expect(isTerminalProviderRefusal(refusal)).toBe(true);
    expect(shouldAgentContinueAfterReply(refusal)).toBe(false);
  });
});

describe("consumeAgentStopStreamDelta", () => {
  it("turns a concatenated stop token into an immediate stream boundary", () => {
    const result = consumeAgentStopStreamDelta(
      INITIAL_AGENT_STOP_STREAM_STATE,
      "Finished.\n\nAGENT_STOPI'll start something else.",
    );

    expect(result.delta).toBe("Finished.\n\nAGENT_STOP");
    expect(result.emittedStop).toBe(true);
    expect(result.state.stopped).toBe(true);
  });

  it("recognizes a token split across provider deltas", () => {
    const first = consumeAgentStopStreamDelta(
      INITIAL_AGENT_STOP_STREAM_STATE,
      "Finished.\n\nAGENT_",
    );
    const second = consumeAgentStopStreamDelta(first.state, "STOPPinch is working.");

    expect(first.delta).toBe("Finished.\n\nAGENT_");
    expect(first.emittedStop).toBe(false);
    expect(second.delta).toBe("STOP");
    expect(second.emittedStop).toBe(true);
  });

  it("drops later deltas after the control token has stopped the stream", () => {
    const stopped = consumeAgentStopStreamDelta(
      INITIAL_AGENT_STOP_STREAM_STATE,
      "Done. AGENT_STOP",
    );

    expect(consumeAgentStopStreamDelta(stopped.state, "More work").delta).toBe("");
  });

  it("does not match a token embedded in an identifier", () => {
    const result = consumeAgentStopStreamDelta(
      INITIAL_AGENT_STOP_STREAM_STATE,
      "MY_AGENT_STOPWATCH remains ordinary prose.",
    );

    expect(result.delta).toBe("MY_AGENT_STOPWATCH remains ordinary prose.");
    expect(result.emittedStop).toBe(false);
  });

  it("does not turn an ordinary progress mention into a stop", () => {
    const result = consumeAgentStopStreamDelta(
      INITIAL_AGENT_STOP_STREAM_STATE,
      "I’m auditing the stuck microphone, queued follow-ups/AGENT_STOP, and browser teardown next.",
    );

    expect(result.delta).toBe(
      "I’m auditing the stuck microphone, queued follow-ups/AGENT_STOP, and browser teardown next.",
    );
    expect(result.emittedStop).toBe(false);
    expect(result.state.stopped).toBe(false);
  });

  it("does not stop when a progress update ends with a path-like token mention", () => {
    const result = consumeAgentStopStreamDelta(
      INITIAL_AGENT_STOP_STREAM_STATE,
      "Starting with the stuck microphone and queued follow-ups/AGENT_STOP",
    );

    expect(result.delta).toBe(
      "Starting with the stuck microphone and queued follow-ups/AGENT_STOP",
    );
    expect(result.emittedStop).toBe(false);
  });

  it("does not reconsider an inline mention when preceding prose leaves the stream tail", () => {
    const first = consumeAgentStopStreamDelta(
      INITIAL_AGENT_STOP_STREAM_STATE,
      "The instructions explain " + "`AGENT_STOP` in a paragraph. ".padEnd(96, "x"),
    );
    const next = consumeAgentStopStreamDelta(first.state, " The reply continues.");

    expect(first.emittedStop).toBe(false);
    expect(next.emittedStop).toBe(false);
    expect(next.delta).toBe(" The reply continues.");
  });

  it("preserves the line prefix when a mention is split across deltas", () => {
    const first = consumeAgentStopStreamDelta(
      INITIAL_AGENT_STOP_STREAM_STATE,
      "The instructions explain" + " ".repeat(96) + "`AGENT_",
    );
    const next = consumeAgentStopStreamDelta(first.state, "STOP` in an example.");

    expect(next.emittedStop).toBe(false);
    expect(next.delta).toBe("STOP` in an example.");
  });
});

describe("appendAgentStreamText", () => {
  it("separates prose that resumes after a terminal stop token", () => {
    const text = appendAgentStreamText(
      "Please test the garment.\n\nAGENT_STOP",
      "Pinch is working, so I’ll inspect the doors next.",
    );

    expect(text).toBe(
      "Please test the garment.\n\nAGENT_STOP\n\nPinch is working, so I’ll inspect the doors next.",
    );
    expect(extractAgentStopSignoff(text)).toEqual({
      hasStop: true,
      text: "Please test the garment.\n\nPinch is working, so I’ll inspect the doors next.",
    });
  });

  it("does not add spacing to ordinary chunks or an existing line break", () => {
    expect(appendAgentStreamText("Ordinary ", "prose")).toBe("Ordinary prose");
    expect(appendAgentStreamText("Done. AGENT_STOP", "\nNext line")).toBe(
      "Done. AGENT_STOP\nNext line",
    );
  });

  it("adds the resumed-output boundary only once across later stream chunks", () => {
    const firstChunk = appendAgentStreamText("Done. AGENT_STOP", "Pinch");

    expect(appendAgentStreamText(firstChunk, " is working.")).toBe(
      "Done. AGENT_STOP\n\nPinch is working.",
    );
  });
});

describe("extractAgentStopSignoff", () => {
  it.each([
    "Done. AGENT_STOP",
    "Done. `AGENT_STOP`",
    'Done. "AGENT_STOP"',
    "Done. (AGENT_STOP)",
    "Done. **AGENT_STOP**",
    "Done. ‘AGENT_STOP’.…",
  ])("recognizes wrapped terminal stop tokens: %s", (message) => {
    expect(containsAgentStopToken(message)).toBe(true);
    expect(extractAgentStopSignoff(message)).toEqual({ hasStop: true, text: "Done." });
  });

  it("preserves hidden memory metadata after removing the visible signoff", () => {
    expect(
      extractAgentStopSignoff(
        "Done. `AGENT_STOP`\n<oai-mem-citation><citation_entries /></oai-mem-citation>",
      ),
    ).toEqual({
      hasStop: true,
      text: "Done.\n<oai-mem-citation><citation_entries /></oai-mem-citation>",
    });
  });

  it("does not treat an embedded mention as a terminal stop", () => {
    const message = "Do not use AGENT_STOP because work remains.";
    expect(extractAgentStopSignoff(message)).toEqual({ hasStop: false, text: message });
  });

  it("does not treat a terminal path-like mention as a signoff", () => {
    const message = "Starting with the microphone and queued follow-ups/AGENT_STOP";
    expect(extractAgentStopSignoff(message)).toEqual({ hasStop: false, text: message });
    expect(emittedAgentStop(message)).toBe(false);
  });

  it("strips a standalone stop line even when a stray trailing line follows it", () => {
    // Observed live 2026-08-16: the browser bridge read ChatGPT's page footer
    // as the reply's last line, so the token was no longer terminal, the badge
    // never rendered, and the raw control token showed as prose. The Agent loop
    // had already stopped on it — only the display disagreed.
    expect(
      extractAgentStopSignoff(
        "I won't invent tool results.\n\nAGENT_STOP\n\nChatGPT is AI and can make mistakes. Check important info.",
      ),
    ).toEqual({
      hasStop: true,
      text: "I won't invent tool results.\n\nChatGPT is AI and can make mistakes. Check important info.",
    });
  });

  it.each(["**AGENT_STOP**", '"AGENT_STOP"', "`AGENT_STOP`", "AGENT_STOP."])(
    "strips a wrapped standalone stop line: %s",
    (line) => {
      expect(extractAgentStopSignoff(`Done.\n\n${line}\n\nFooter text.`)).toEqual({
        hasStop: true,
        text: "Done.\n\nFooter text.",
      });
    },
  );

  it("leaves a stop token that is part of a sentence alone", () => {
    // The standalone-line rule must not reach prose about the protocol: a
    // token inside a sentence is discussion, and cutting the line would maul
    // the answer.
    const message = "End your message with AGENT_STOP when finished.\n\nMore detail follows.";
    expect(extractAgentStopSignoff(message)).toEqual({ hasStop: false, text: message });
  });

  it("ignores a standalone stop line buried far above the end of a long reply", () => {
    // Scoped to the same trailing window the Agent loop uses, so the display
    // and the loop cannot disagree about whether the agent stopped.
    const message = `Done.\n\nAGENT_STOP\n\n${"x".repeat(400)}`;
    expect(extractAgentStopSignoff(message)).toEqual({ hasStop: false, text: message });
    expect(emittedAgentStop(message)).toBe(false);
  });

  it("agrees with the loop: a stripped display always means the loop stopped", () => {
    const message = "All done.\n\nAGENT_STOP\n\nChatGPT can make mistakes.";
    expect(extractAgentStopSignoff(message).hasStop).toBe(true);
    expect(emittedAgentStop(message)).toBe(true);
    expect(shouldAgentContinueAfterReply(message)).toBe(false);
  });
});

describe("isProviderAuthenticationFailure", () => {
  it.each([
    "Failed to authenticate: OAuth session expired and could not be refreshed",
    "Authentication required. Please run /login.",
    "Not logged in",
    "Unauthorized: request rejected",
    "401 Unauthorized",
    "⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.",
    "UNAUTHENTICATED (code 401): Request had invalid authentication credentials.",
    "Invalid API key",
  ])("recognizes provider login failures: %s", (message) => {
    expect(isProviderAuthenticationFailure(message)).toBe(true);
  });

  it("does not confuse transient or quota errors with a logged-out provider", () => {
    expect(isProviderAuthenticationFailure("API Error: Unable to connect (ECONNRESET)")).toBe(
      false,
    );
    expect(isProviderAuthenticationFailure("Usage credits are required for fast mode.")).toBe(
      false,
    );
  });

  // This heuristic also scans assistant prose. An agent *talking about*
  // authorization — ADB device states, HTTP APIs, permissions — must never be
  // classified as a logged-out provider: doing so once killed a healthy
  // session mid-turn and looped auth-resume against a finished thread.
  it("does not treat prose that mentions authorization as a credential failure", () => {
    expect(
      isProviderAuthenticationFailure(
        "The target still does not appear in ADB\u2014there is no connected or unauthorized device entry. I\u2019ll keep watching briefly in case your message meant the headset is now connected and macOS is still enumerating it.",
      ),
    ).toBe(false);
    expect(
      isProviderAuthenticationFailure(
        "If the endpoint returns unauthorized responses, add the bearer token to the request headers.",
      ),
    ).toBe(false);
    expect(
      isProviderAuthenticationFailure(
        `Authentication failed for the staging cluster. ${"The deploy pipeline logs show the rollout halted at step 4 of 9, and the smoke tests were skipped entirely. ".repeat(3)}`,
      ),
    ).toBe(false);
  });

  it("still recognizes auth-context session expiry", () => {
    expect(isProviderAuthenticationFailure("OAuth session expired; run login again")).toBe(true);
    expect(isProviderAuthenticationFailure("Your session has expired. Please log in.")).toBe(true);
    expect(isProviderAuthenticationFailure("The tmux session has expired after the reboot.")).toBe(
      false,
    );
  });

  // 2026-08-30: the agent reported that a WEBSITE's dashboard
  // session expired. "Auth0" matched `auth\w*` and "a login" matched
  // `log ?in` near "session expired", so a healthy finishing turn was stopped
  // as a logged-out provider and its prose became the thread's error banner.
  it("does not treat a report about a website's expired session as a provider failure", () => {
    expect(
      isProviderAuthenticationFailure(
        "Auth0 dashboard session expired. Rather than block on a login, I can pre-check the callback URL directly against Auth0's `/authorize` endpoint — no config change, no side effects.",
      ),
    ).toBe(false);
    expect(
      isProviderAuthenticationFailure(
        "The Okta admin session expired again; I'll retry the token exchange after refreshing the SSO cookie.",
      ),
    ).toBe(false);
  });
});

describe("emittedAgentStop (continuation stop-gate)", () => {
  it("checks the full line prefix at the edge of the trailing search window", () => {
    const mention = "`AGENT_STOP` in a paragraph. ".padEnd(300, "x");

    expect(emittedAgentStop(`The instructions explain ${mention}`)).toBe(false);
  });

  it("honors a terminal token exactly like the strict parser", () => {
    expect(emittedAgentStop("All done.\n\nAGENT_STOP")).toBe(true);
    expect(emittedAgentStop('Finished. "AGENT_STOP"')).toBe(true);
  });

  it("honors a token followed by a short closing sentence or footer", () => {
    expect(emittedAgentStop("Everything is verified. AGENT_STOP\n\n(nothing left to verify)")).toBe(
      true,
    );
    expect(emittedAgentStop("Done. AGENT_STOP\n\n---\nSee the summary above.")).toBe(true);
  });

  it("does not stop on a mid-essay mention far from the end", () => {
    const filler =
      "The plan continues with several verification passes over each module in the repository. ".repeat(
        10,
      );
    expect(emittedAgentStop(`I will only emit AGENT_STOP once finished. ${filler}`)).toBe(false);
  });

  it("never matches the token inside a larger identifier", () => {
    expect(emittedAgentStop("Set MY_AGENT_STOPWATCH=1 before running.")).toBe(false);
  });

  it("does not stop on a trailing path-like protocol mention", () => {
    expect(emittedAgentStop("Next: queued follow-ups/AGENT_STOP")).toBe(false);
  });
});

describe("shouldAgentContinueAfterReply", () => {
  it("does not retry Antigravity credit and quota warnings stored as replies", () => {
    expect(shouldAgentContinueAfterReply("⚠ Your AI credits balance is too low to continue.")).toBe(
      false,
    );
    expect(
      shouldAgentContinueAfterReply(
        "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 64h58m45s.",
      ),
    ).toBe(false);
    expect(
      shouldAgentContinueAfterReply(
        "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h8m5s.",
      ),
    ).toBe(false);
  });

  it("stops when the token is wrapped or trailed by a short postscript", () => {
    expect(shouldAgentContinueAfterReply("Complete. `AGENT_STOP`")).toBe(false);
    expect(shouldAgentContinueAfterReply("Complete. AGENT_STOP\n\nAll checks passed.")).toBe(false);
  });

  it("continues on an ordinary progress reply", () => {
    expect(
      shouldAgentContinueAfterReply("Implemented the parser; moving on to the integration tests."),
    ).toBe(true);
  });
});

describe("isTerminalProviderRefusal", () => {
  it("keeps a wrapped reviewer isolation failure terminal even in a long process diagnostic", () => {
    expect(
      isTerminalProviderRefusal(
        "ProviderAdapterProcessError: ReviewerIsolationError: Codex could not verify " +
          "x".repeat(400),
      ),
    ).toBe(true);
  });

  // Reported 2026-08-15: a provider bridge tripped its own breaker and the
  // resume retried it every 15s, republishing "Provider turn start failed"
  // under a permanent "Auto-resuming thread…" with nothing to cancel.
  it("recognises a provider that has stopped accepting turns", () => {
    expect(
      isTerminalProviderRefusal(
        "this session has failed 5 turns in a row; refusing to start another until the cause is fixed.",
      ),
    ).toBe(true);
    expect(isTerminalProviderRefusal("The bridge is disabled by the operator: runaway loop")).toBe(
      true,
    );
    expect(
      isTerminalProviderRefusal(
        "Claude Code isn't installed. Install Claude Code, or set its path in Settings → Providers.",
      ),
    ).toBe(true);
    expect(
      isTerminalProviderRefusal("The review folder is missing, so the provider could not start."),
    ).toBe(true);
  });

  // OpenCode Zen's 402 is billing, not weather: no retry can clear it.
  it("retires an OpenCode Zen billing refusal", () => {
    expect(
      isTerminalProviderRefusal(
        "OpenCode Zen declined this request because the account has no credit left for the opencode/union-alpha model (HTTP 402 Payment Required). Add credit to your OpenCode Zen account at https://opencode.ai/zen, or switch this thread to a different model, then send the message again.",
      ),
    ).toBe(true);
    expect(
      isTerminalProviderRefusal(
        "Streaming response failed: [api_error] upstream provider error (HTTP 402)",
      ),
    ).toBe(false);
  });

  // 2026-10-12: Muse relayed this on every attempt and was retried eight times.
  it("retires the Meta API billing refusal Muse relays", () => {
    expect(
      isTerminalProviderRefusal(
        "API error 402 [request_id=9d8b8afb-adb3-4a96-a253-4b80746b4cbb]: Billing verification failed. Please check your payment method. (billing_error)",
      ),
    ).toBe(true);
  });

  // A busy provider is a wait, not a refusal — retrying is correct there.
  it("leaves waits and transient failures to the retry path", () => {
    expect(isTerminalProviderRefusal("A browser turn is already active")).toBe(false);
    expect(isTerminalProviderRefusal("API error: 503 service unavailable")).toBe(false);
    expect(isTerminalProviderRefusal("")).toBe(false);
  });

  it("retires a usage limit, so the thread pauses instead of retrying into it", () => {
    expect(isTerminalProviderRefusal("You've hit your usage limit. Upgrade to Pro.")).toBe(true);
    expect(isTerminalProviderRefusal("You\u2019ve hit your session limit · resets 4pm")).toBe(true);
    expect(isTerminalProviderRefusal("model not found: grok-retired")).toBe(true);
    expect(isTerminalProviderRefusal("Invalid params")).toBe(true);
  });

  it("retires an AGY quota rejection but not a plain rate limit", () => {
    expect(
      isTerminalProviderRefusal(
        "Antigravity was rejected by Google with RESOURCE_EXHAUSTED (429). Check the account quota or switch accounts before retrying.",
      ),
    ).toBe(true);
    expect(
      isTerminalProviderRefusal(
        "Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h8m5s.",
      ),
    ).toBe(true);
    expect(isTerminalProviderRefusal("HTTP 429: retry in one second")).toBe(false);
  });

  it("lets Muse progress timeouts restart instead of retiring", () => {
    expect(
      isTerminalProviderRefusal(
        "[muse-progress-timeout] Muse stopped reporting progress after its recovery window. The turn was stopped; resume it when ready.",
      ),
    ).toBe(false);
    expect(isTerminalProviderRefusal("Muse request timed out; retrying upstream")).toBe(false);
    expect(isTerminalProviderRefusal("muse-progress-timeout was mentioned in the log")).toBe(false);
  });

  // Same guard as the authentication check: prose is not a status line.
  it("ignores an agent merely discussing a refusal", () => {
    expect(isTerminalProviderRefusal("x".repeat(401) + " refusing to start")).toBe(false);
  });
});

describe("sessionNeedsProviderReset", () => {
  it("resets an error session and a still-ready session whose breaker has tripped", () => {
    expect(
      sessionNeedsProviderReset({
        status: "error",
        lastError: "spawn failed",
      }),
    ).toBe(true);
    expect(
      sessionNeedsProviderReset({
        status: "ready",
        lastError:
          "this session has failed 5 turns in a row; refusing to start another until the cause is fixed. Stop and restart the session to reset the breaker.",
      }),
    ).toBe(true);
  });

  it("leaves a healthy session alone", () => {
    expect(sessionNeedsProviderReset({ status: "ready", lastError: null })).toBe(false);
    expect(sessionNeedsProviderReset({ status: "stopped", lastError: null })).toBe(false);
    expect(sessionNeedsProviderReset(null)).toBe(false);
  });
});

describe("stripAgentStopToken", () => {
  it("strips standalone, wrapped, trailing, and inline AGENT_STOP tokens for notifications", () => {
    expect(stripAgentStopToken("Build succeeded.\n\nAGENT_STOP")).toBe("Build succeeded.");
    expect(stripAgentStopToken("All done! `AGENT_STOP`")).toBe("All done!");
    expect(stripAgentStopToken("Finished AGENT_STOP Next step ready.")).toBe(
      "Finished Next step ready.",
    );
    expect(stripAgentStopToken("Report ready (AGENT_STOP)")).toBe("Report ready");
    expect(stripAgentStopToken("AGENT_STOP")).toBe("");
    expect(stripAgentStopToken("Plain update without control token.")).toBe(
      "Plain update without control token.",
    );
  });

  it("preserves identifiers, paths, balanced wrappers, and paragraph breaks", () => {
    expect(stripAgentStopToken("Fixed MY_AGENT_STOPWATCH timer bug")).toBe(
      "Fixed MY_AGENT_STOPWATCH timer bug",
    );
    expect(stripAgentStopToken("Updated AGENT_STOP_TOKEN regex")).toBe(
      "Updated AGENT_STOP_TOKEN regex",
    );
    expect(stripAgentStopToken("Audited queued follow-ups/AGENT_STOP")).toBe(
      "Audited queued follow-ups/AGENT_STOP",
    );
    expect(stripAgentStopToken('Agent said "Done. AGENT_STOP" and left.')).toBe(
      'Agent said "Done." and left.',
    );
    expect(stripAgentStopToken("Report ready (see logs; AGENT_STOP)")).toBe(
      "Report ready (see logs;)",
    );
    expect(stripAgentStopToken("Finished **bold AGENT_STOP**")).toBe("Finished **bold**");
    expect(stripAgentStopToken("Paragraph one AGENT_STOP\n\nParagraph two")).toBe(
      "Paragraph one\n\nParagraph two",
    );
  });
});
