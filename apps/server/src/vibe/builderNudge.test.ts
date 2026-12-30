import { describe, expect, it } from "vite-plus/test";

import { nudgeCanHelp, refusalInReply } from "./builderNudge.ts";

describe("nudgeCanHelp", () => {
  it.each([
    null,
    "",
    "The provider session ended unexpectedly.",
    "Request timed out",
    "API Error: 500 Internal server error",
    "API error: 503 overloaded",
    "read ECONNRESET",
    "Reading model output: file not found in cache.",
  ])("lets a Builder carry on after %j", (error) => {
    expect(nudgeCanHelp(error)).toBe(true);
  });

  it.each([
    // Usage and credit.
    "You've hit your usage limit. Resets at 5pm.",
    "Rate limit exceeded (429)",
    "Out of usage credits (402 payment required)",
    // Sign-in and access.
    "Failed to authenticate: OAuth session expired and could not be refreshed",
    "Not logged in · Please run /login",
    "403 Forbidden",
    // The model or the request.
    "The model `mock-model` does not exist or you do not have access to it.",
    "The 'mock-model' model is not supported when using this account.",
    "Provider rejected the request as invalid: too many images",
    "Provider switch failed: no such account",
    "Provider validation failed in ProviderService.sendTurn: unknown option",
    'API Error: 400 {"type":"error","error":{"type":"invalid_request_error"}}',
    // The computer.
    "ENOSPC: no space left on device",
  ])("leaves %j to the owner", (error) => {
    expect(nudgeCanHelp(error)).toBe(false);
  });
});

describe("refusalInReply", () => {
  it.each([
    ["You've hit your weekly limit · resets Dec 5 · out of usage credits", "usage-limit"],
    ["Credit balance is too low", "usage-limit"],
    ["You’ve hit your usage limit. Visit the usage page to purchase more credits.", "usage-limit"],
    ["Individual quota reached. Please upgrade your subscription.", "usage-limit"],
    ["Rate limit exceeded", "usage-limit"],
    ["API Error: 402 Payment Required", "usage-limit"],
    ["Invalid API key · Please run /login", "other"],
    ["Model not found: mock-model", "other"],
    // A Builder's own words, also when they mention something that reads like a refusal.
    ["", null],
    ["The tests are next.", null],
    ["Xcode is not installed here, so the simulator run is left.", null],
    ["The session limit setting now saves. Next I run the tests.", null],
    ["The checkout page shows Payment Required for an empty cart. Tests are next.", null],
    ["API Error: 503 overloaded", null],
    [`The usage limit card now says when it resets. ${"More detail. ".repeat(40)}`, null],
  ] as const)("reads %j as %j", (reply, expected) => {
    expect(refusalInReply(reply)).toBe(expected);
  });

  it.each([
    "429: rate limit exceeded",
    "Rate limit exceeded while streaming the response",
    "Streaming response failed: [rate_limit_error] Rate limit exceeded",
    '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded"}}',
    "Fast mode disabled · usage credits exhausted",
    // Reads like the above, so this report goes to the owner as well.
    "Added a check for quota exceeded. Next: docs.",
  ])("leaves %j to the owner, as it may be a limit", (reply) => {
    expect(refusalInReply(reply)).not.toBeNull();
  });
});
