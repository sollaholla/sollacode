import { describe, expect, it } from "vite-plus/test";

import { T3_BROWSER_CONTROL_POLICY } from "./browserControlPolicy.ts";

describe("T3 browser control policy", () => {
  it("prefers preview strongly but allows a fallback when preview genuinely cannot do the task", () => {
    // Preview is the default and strongly preferred surface, not an absolute
    // prohibition on everything else.
    expect(T3_BROWSER_CONTROL_POLICY).toContain(
      "default and strongly preferred browser-control surface",
    );
    expect(T3_BROWSER_CONTROL_POLICY).not.toContain(
      "required and exclusive browser-control surface",
    );
    // A failed/awkward preview call is NOT license to switch surfaces...
    expect(T3_BROWSER_CONTROL_POLICY).toContain("Do not reach for computer-control tools");
    expect(T3_BROWSER_CONTROL_POLICY).toContain("preview_status");
    expect(T3_BROWSER_CONTROL_POLICY).toContain("preview_open");
    // A tab the person took over is waited for, not worked around in a new
    // tab; new tabs for other work stay allowed.
    expect(T3_BROWSER_CONTROL_POLICY).toContain("wait for control to come back to that same tab");
    expect(T3_BROWSER_CONTROL_POLICY).toContain("New tabs are still fine for unrelated work");
    // ...and it is no reason to stop: the refusal waits, and the agent keeps waiting.
    expect(T3_BROWSER_CONTROL_POLICY).toContain("waits up to 40 seconds for the tab to come back");
    expect(T3_BROWSER_CONTROL_POLICY).toContain(
      "Do not give up, end your turn, or reply `AGENT_STOP` while the person has a tab",
    );
    expect(T3_BROWSER_CONTROL_POLICY).toContain(
      "never to get around a tab the person has taken over",
    );
    // ...but a genuinely impossible-in-preview task may use other tools,
    // including computer use and local tools, without disrupting the user.
    expect(T3_BROWSER_CONTROL_POLICY).toContain("GENUINELY impossible in the preview browser");
    expect(T3_BROWSER_CONTROL_POLICY).toContain("computer-use tools and tools that run locally");
    expect(T3_BROWSER_CONTROL_POLICY).toContain("take care not to disrupt the user");
    expect(T3_BROWSER_CONTROL_POLICY).not.toContain(
      "do not substitute another browser-control surface",
    );
    expect(T3_BROWSER_CONTROL_POLICY).not.toContain("Never use computer-control or computer-use");
    // Sign-in still stays inside preview rather than switching surfaces.
    expect(T3_BROWSER_CONTROL_POLICY).toContain("Authentication, login");
    expect(T3_BROWSER_CONTROL_POLICY).toContain("blocker or user-input flow");
    // Saved logins are filled by the desktop, so the password never reaches
    // the agent or the chat.
    expect(T3_BROWSER_CONTROL_POLICY).toContain("call `preview_credentials` first");
    expect(T3_BROWSER_CONTROL_POLICY).toContain("`preview_fill_credential`");
    expect(T3_BROWSER_CONTROL_POLICY).toContain(
      "Never ask the user to paste a password, PIN, or code into chat",
    );
    // When a Google session is already signed in, agents try clicking through
    // first instead of immediately interrupting the person.
    expect(T3_BROWSER_CONTROL_POLICY).toContain("preview_status.googleSessionPresent: true");
    expect(T3_BROWSER_CONTROL_POLICY).toContain(
      "try clicking through the Google sign-in, account chooser, and confirmation flow first",
    );
    expect(T3_BROWSER_CONTROL_POLICY).toContain("try_existing_session");
    expect(T3_BROWSER_CONTROL_POLICY).toContain("retryAfterFailure: true");
    // A PIN prompt gets the same saved-entry treatment as a sign-in.
    expect(T3_BROWSER_CONTROL_POLICY).toContain("for a PIN or code, call `preview_credentials`");
    // Unchanged operational guidance survives. Agents no longer own dedicated
    // browsers (scrapped in 0.1.214); ownership is per thread, so the
    // hands-off rule is now phrased against threads rather than agents.
    expect(T3_BROWSER_CONTROL_POLICY).toContain("Never pass tab IDs from another thread");
    expect(T3_BROWSER_CONTROL_POLICY).toContain("Tabs outside the current thread are off-limits");
    expect(T3_BROWSER_CONTROL_POLICY).toContain("downloadApprovalRequired");
    expect(T3_BROWSER_CONTROL_POLICY).toContain("preview_wait_for_download");
    expect(T3_BROWSER_CONTROL_POLICY).toContain("PDF viewers");
    expect(T3_BROWSER_CONTROL_POLICY).toContain("preview_resize");
    expect(T3_BROWSER_CONTROL_POLICY).toContain("320×200");
    // `visible` is presentation, not permission. A Suno session stalled on
    // 2026-08-31 because the agent read `visible: false` on an available tab as
    // a blocker and abandoned work the user had already approved.
    expect(T3_BROWSER_CONTROL_POLICY).toContain("`visible` is presentation only");
    expect(T3_BROWSER_CONTROL_POLICY).toContain("`visible: false` is an ordinary background tab");
    expect(T3_BROWSER_CONTROL_POLICY).toContain("never blocks anything");
    expect(T3_BROWSER_CONTROL_POLICY).toContain("keep driving it");
    expect(T3_BROWSER_CONTROL_POLICY).toContain("Never stall approved work");
    // Anti-abuse guardrail is retained regardless of surface.
    expect(T3_BROWSER_CONTROL_POLICY).toContain("Never try to defeat anti-bot checks");
  });
});
