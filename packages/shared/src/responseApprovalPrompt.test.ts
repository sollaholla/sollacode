import { describe, expect, it } from "vite-plus/test";

import { agentModeAnswersForRequest } from "./agentMode.ts";
import {
  buildResponseApprovalQuestion,
  buildResponseRequestNudgePrompt,
  extractResponseApprovalPrompt,
  extractResponseSignInReason,
  hasResponseWaitingOnPerson,
  isLiveResponseApprovalPrompt,
  isResponseApprovalQuestion,
  isResponseApprovalRequestId,
  isResponseRequestNudgeMessageId,
  MAX_RESPONSE_APPROVAL_CONTEXT_CHARS,
  MAX_RESPONSE_APPROVAL_QUESTION_CHARS,
  parseResponseApprovalPrompt,
  RESPONSE_APPROVAL_APPROVE_CHOICE,
  RESPONSE_APPROVAL_DISMISS_CHOICE,
  RESPONSE_APPROVAL_QUESTION_ID,
  responseApprovalAnswerFromUnknown,
  responseApprovalRequestId,
  responseRequestNudgeMessageId,
} from "./responseApprovalPrompt.ts";

describe("extractResponseSignInReason", () => {
  it.each([
    ["Sign into your Acme account.", "Sign into your Acme account"],
    ["Please sign in.", "Please sign in"],
    ["Please sign back in to your Acme account.", "Please sign back in to your Acme account"],
    ["To continue, please sign in to Acme.", "To continue, please sign in to Acme"],
    [
      "The account is signed out. **Please sign in to Acme.** I’ll finish the report meanwhile.",
      "Please sign in to Acme",
    ],
    ["Please sign in at https://example.com/?code=untrusted", "Please sign in at"],
  ])("captures %j without using a site link", (text, reason) => {
    expect(extractResponseSignInReason(text)).toBe(reason);
  });

  it.each([
    'The page says "Please sign in".',
    "> Please sign in to your Acme account.",
    "The guide reads:\n> Sign into your account.",
    "## Please sign in",
    "~~~\nPlease sign in to your Acme account.\n~~~",
    "I can sign into your account if needed.",
    "Please don't sign in.",
  ])("ignores quoted, instructional, or negated text %j", (text) => {
    expect(extractResponseSignInReason(text)).toBeNull();
  });
});

describe("extractResponseApprovalPrompt", () => {
  it("captures an explicit Waiting on you without a question mark", () => {
    expect(
      extractResponseApprovalPrompt(
        "The report is drafted.\n\n**Waiting on you:** Upload the spreadsheet.\n\nAGENT_STOP",
      ),
    ).toEqual({
      kind: "waiting-on-you",
      question: "Upload the spreadsheet.",
      context: "The report is drafted.\n\n**Waiting on you:** Upload the spreadsheet.",
    });
  });

  it.each([
    ["Waiting on your call.", "Waiting on your call."],
    ["Still waiting on you, unchanged:", "Still waiting on you, unchanged:"],
    ["I’m still waiting on your call.", "I’m still waiting on your call."],
    ["It’s waiting for you to pick a time.", "It’s waiting for you to pick a time."],
    ["**Waiting for your approval:** Review the changes.", "Review the changes."],
    ["## Awaiting your decision", "Awaiting your decision"],
    ["- Standing by for your go-ahead", "Standing by for your go-ahead"],
    ["You still need to choose a time.", "You still need to choose a time."],
    ["**You still need:** A copy of the receipt.", "A copy of the receipt."],
    ["You still owe Acme your dates.", "You still owe Acme your dates."],
    [
      "I’ll wait for your confirmation before applying it.",
      "I’ll wait for your confirmation before applying it.",
    ],
  ])("captures %s with the preceding context", (status, question) => {
    const context = `The draft is ready.\n\n${status}`;
    expect(extractResponseApprovalPrompt(`${context}\n\nAGENT_STOP`)).toEqual({
      kind: "waiting-on-you",
      question,
      context,
    });
  });

  it("captures a waiting statement at the end of a prose paragraph", () => {
    const context = "The draft is ready. Waiting on your call before I publish it.";
    expect(extractResponseApprovalPrompt(context)).toEqual({
      kind: "waiting-on-you",
      question: "Waiting on your call before I publish it.",
      context,
    });
  });

  it("captures a delegated agent waiting for a go/no-go in the same sentence", () => {
    const context =
      "The agent asked whether the package is ready. I told it to hold, and it's waiting for your go/no-go.";
    expect(extractResponseApprovalPrompt(context)).toEqual({
      kind: "waiting-on-you",
      question: "it's waiting for your go/no-go.",
      context,
    });
    expect(
      extractResponseApprovalPrompt(
        "I restarted the task, and it's waiting for your build to finish.",
      ),
    ).toBeNull();
  });

  it.each(["still waiting on your approval for that fix", "still waiting on you"])(
    "captures a parenthetical request alongside unrelated work: %s",
    (status) => {
      const context = `Only the known rendering errors (${status}). Installing and running the smoke test:`;
      expect(extractResponseApprovalPrompt(context)).toEqual({
        kind: "waiting-on-you",
        question: status,
        context,
      });
    },
  );

  it("captures an outstanding action and its context in a prose paragraph", () => {
    const context =
      "Nothing is due today. You still owe Acme your dates. I need those dates before I can draft the reply.";
    expect(extractResponseApprovalPrompt(context)).toEqual({
      kind: "waiting-on-you",
      question: "You still owe Acme your dates. I need those dates before I can draft the reply.",
      context,
    });
  });

  it("captures a stated blocker that echoes the Agent-mode stop rule", () => {
    // Shape of a real Agent-mode sign-off (2026-12-05) that never reached the
    // waiting-on-you list: the blocker is mid-reply, followed by a work list.
    const blocker =
      "**Concrete blocker requiring your input:** The editor (`PID 4812`) is stuck on the modal dialog **Builds need the new pipeline** (`OK`) from the earlier test run.";
    const reply = [
      "Fixed four more shader defects before compiling.",
      blocker,
      "**Remaining once you click OK in the editor and reply:**\n1. Recompile and verify 0 errors.\n2. Profile Play Mode.",
      "AGENT_STOP",
    ].join("\n\n");
    const prompt = extractResponseApprovalPrompt(reply);
    expect(prompt?.kind).toBe("waiting-on-you");
    expect(prompt?.question).toMatch(/^The editor \(PID 4812\) is stuck on the modal dialog/u);
    expect(hasResponseWaitingOnPerson(reply)).toBe(true);
  });

  it.each([
    [
      "Windows is still waiting on your go-ahead, since another chat is active there.",
      "Windows is still waiting on your go-ahead, since another chat is active there.",
    ],
    [
      "Two things are waiting on you: whether to ship it, and whether to tag it.",
      "whether to ship it, and whether to tag it.",
    ],
    ["Going to production needs your go-ahead.", "Going to production needs your go-ahead."],
    [
      "The download gate requires your action before I can finish the comparison.",
      "The download gate requires your action before I can finish the comparison.",
    ],
    [
      "The Fly.io payments are still waiting on you.",
      "The Fly.io payments are still waiting on you.",
    ],
    ["Blocker that needs your decision: keep or drop the cache.", "keep or drop the cache."],
  ])("captures a waiting claim with its own subject: %s", (status, question) => {
    const context = `The draft is ready.\n\n${status}`;
    expect(extractResponseApprovalPrompt(`${context}\n\nAGENT_STOP`)).toEqual({
      kind: "waiting-on-you",
      question,
      context,
    });
  });

  it.each([
    "**What needs your eye today (Thu Dec 31):**",
    "**What still needs your attention:**",
    "**What needs your review:**",
    "What needs your final say:",
    "**What needs your careful review today (Thu Dec 31):**",
    "**What needs your second opinion**",
    "**What still needs you:**",
    "## What needs you this week (Dec 28 to Jan 3)",
    "__What still needs your eyes here__",
    "What needs your approval in the release chat:",
    "**Still needs your eye:**",
    "**Still needs your review:**",
    "**Still needs your attention:**",
    "**Still needs your approval:**",
    "**Still needs your look:**",
    "**Still needs you:**",
    "Still needs your final say:",
    "**Still needs your go/no-go**:",
    "What still needs your second opinion:",
    "Still needs your verification:",
    "Still needs your review of the token policy:",
    "Still needs your review of the SSH public key policy:",
  ])("recognizes the action heading %s with or without details", (heading) => {
    expect(extractResponseApprovalPrompt(heading)?.kind).toBe("waiting-on-you");
    expect(hasResponseWaitingOnPerson(heading)).toBe(true);
    const context = `${heading}\nCheck the renewal date.`;
    expect(extractResponseApprovalPrompt(`${context}\n\nThe archive is up to date.`)).toEqual({
      kind: "waiting-on-you",
      question: "Check the renewal date.",
      context,
    });
  });

  it.each([
    "The renewal still needs your review before Friday.",
    "The installation still needs your approval in the release chat.",
    "The contract needs your signature today.",
    "The draft still needs your feedback now.",
    "The report needs your attention this week.",
    "The draft requires your input here.",
    "The release needs your approval at noon.",
    "The team needs your review of the terms.",
    "The renewal needs your decision by Friday.",
    "The draft needs your feedback from yesterday.",
    "The team still needs your help with the report.",
    "Still needs you to choose a date.",
    "Needs your help choosing a time.",
    "This needs your approval first.",
    "Still needs you there at noon.",
  ])("keeps a qualified waiting sentence intact: %s", (text) => {
    expect(extractResponseApprovalPrompt(text)).toEqual({
      kind: "waiting-on-you",
      question: text,
      context: text,
    });
    expect(hasResponseWaitingOnPerson(text)).toBe(true);
  });

  it.each([
    "eye",
    "eyes",
    "look",
    "review",
    "check",
    "call",
    "choice",
    "pick",
    "word",
    "feedback",
    "signature",
    "blessing",
    "take",
    "verification",
  ])("recognizes the same human action across requests for your %s", (noun) => {
    for (const text of [
      `Needs your ${noun}:`,
      `What needs your ${noun}:`,
      `Still needs your ${noun}.`,
      `This needs your ${noun}.`,
      `The renewal still needs your ${noun}.`,
      `One blocker requires your ${noun}.`,
    ]) {
      expect(extractResponseApprovalPrompt(text)?.kind, text).toBe("waiting-on-you");
      expect(hasResponseWaitingOnPerson(text), text).toBe(true);
    }
  });

  it.each([
    "What needs your review by 5:00 PM:",
    "**What needs your review by 5:00 PM:**",
    "What needs your second opinion by 5:00 PM:",
    "## What still needs you today at 17:30 (Thu Dec 31)",
    "Still needs your final say by 9:15am:",
  ])("keeps the clock in %s out of the bullet preview", (heading) => {
    const context = `${heading}\n- Billing.`;
    expect(extractResponseApprovalPrompt(context)).toEqual({
      kind: "waiting-on-you",
      question: "- Billing.",
      context,
    });
    expect(hasResponseWaitingOnPerson(context)).toBe(true);
  });

  it("keeps clock times in inline details after a timed heading", () => {
    const context = "**What needs your review by 5:00 PM:** Confirm the 6:30 PM booking.";
    expect(extractResponseApprovalPrompt(context)).toEqual({
      kind: "waiting-on-you",
      question: "Confirm the 6:30 PM booking.",
      context,
    });
  });

  it("allows a technical topic in the details of an action label", () => {
    const context = "Still needs your final say: Rotate the API key today.";
    expect(extractResponseApprovalPrompt(context)).toEqual({
      kind: "waiting-on-you",
      question: "Rotate the API key today.",
      context,
    });
  });

  it.each([
    "**What needs your eye today (Thu Dec 31):**",
    "**Still needs your attention:**",
    "Still needs your review:",
    "What I need from you:",
  ])("previews the immediate bullets under %s without the next section", (heading) => {
    const context = [
      heading,
      "- **Billing notice:** Check your subscription settings.",
      "- **Renewal:** Pick a date.",
    ].join("\n");
    const reply = `${context}\n\nThe archive is up to date.\n\nAGENT_STOP`;
    expect(extractResponseApprovalPrompt(reply)).toEqual({
      kind: "waiting-on-you",
      question: "- Billing notice: Check your subscription settings. - Renewal: Pick a date.",
      context,
    });
    expect(hasResponseWaitingOnPerson(reply)).toBe(true);
  });

  it("keeps inline details, a separated followup and direct questions in priority order", () => {
    const heading = "**What needs your eye today (Thu Dec 31):**";
    const inline = `${heading} Check the terms.\n- Renewal date`;
    expect(extractResponseApprovalPrompt(inline)?.question).toBe("Check the terms.");
    const separated = `${heading}\n\nCheck the terms.`;
    expect(extractResponseApprovalPrompt(separated)).toEqual({
      kind: "waiting-on-you",
      question: "Check the terms.",
      context: separated,
    });
    const direct = `${heading}\n- Check the terms.\nCan you confirm the date?`;
    expect(extractResponseApprovalPrompt(direct)).toEqual({
      kind: "waiting-on-you",
      question: "Can you confirm the date?",
      context: direct,
    });
  });

  it("bounds a long same-block excerpt and its Markdown context", () => {
    const reply = `Still needs your review:\n- **Draft:** ${"x".repeat(5_000)}\n\nUnrelated section.`;
    const prompt = extractResponseApprovalPrompt(reply);
    expect(prompt?.question).toMatch(/^- Draft: x+…$/u);
    expect(prompt?.question).toHaveLength(MAX_RESPONSE_APPROVAL_QUESTION_CHARS);
    expect(prompt?.context).toHaveLength(MAX_RESPONSE_APPROVAL_CONTEXT_CHARS);
    expect(prompt?.context).not.toContain("Unrelated section");
  });

  it.each([
    "Nothing needs your eye today.",
    "Nothing still needs your attention.",
    "Nothing new requires your action today.",
    "No longer needs your approval.",
    "**No blocker requires your review today.**",
    "I checked what needs your attention and handled it.",
    "I can't see what needs your decision.",
    "I'll report anything that still needs your review today.",
    "If anything needs your eye, I will flag it.",
    "This build still needs your token in the environment.",
    "Still needs your token in the environment.",
    "The API needs your verification token in the header.",
    "Still needs your verification token in the header.",
    "Still needs your verification **token** in the header.",
    "Still needs your verification `token` in the header.",
    "**What needs your verification `token` in the header:**",
    "It still needs your verification __token__ in the header.",
    "Still needs your public key in the environment:",
    "**Still needs your SSH public key in the environment:**\n- Set PUBLIC_KEY.",
    "Still needs your token in the environment:",
    "What needs your token in the environment:",
    "**What needs your verification token in the header:**",
    "I checked what needs your final say: nothing is pending.",
    "**Still needs your verification token in the header:**\n- Use the bearer scheme.",
    "What still needs your API key in the environment:",
    "Needs your verification token.",
    "It still needs your verification token.",
    "The task needs your verification-token in the header.",
    "Still needs your verification access token.",
    "This needs your verification API key.",
    "The example reads “What needs your eye today (Thu Dec 31):”",
    '"Still needs your review: check the terms."',
    "'Still needs your review: check the terms.'",
    "> **What still needs you:**",
    "From the guide:\n> The renewal still needs your review today.",
    "`Still needs your review:`",
    "```md\n**What needs your review:**\n- Check the terms.\n```",
    "~~~\nStill needs your look:\n~~~",
    "Nobody is waiting on you.",
    "Nothing is waiting on you right now.",
    "The release is no longer waiting on your approval.",
    "I can't see which of those items are still waiting on you.",
    "I'll report anything that needs your decision tomorrow.",
    "If the heading needs your OK, it asks first.",
    "This build requires your token in the environment.",
    "No blocker requires your input.",
  ])("does not treat %s as waiting on the person", (text) => {
    expect(extractResponseApprovalPrompt(text)).toBeNull();
    expect(hasResponseWaitingOnPerson(text)).toBe(false);
  });

  it("includes details after a waiting status that introduces a list", () => {
    const context =
      "Both drafts are ready.\n\nStill waiting on you, unchanged:\n\n- Pick the shorter or longer draft.";
    expect(extractResponseApprovalPrompt(context)).toEqual({
      kind: "waiting-on-you",
      question: "Still waiting on you, unchanged:",
      context,
    });
  });

  it("captures 'What I need from you:' and 'waiting on one step from you:' handoffs", () => {
    const replyWithWhatINeed = [
      "I can't download the package yet: Hub App is signed in to a different account.",
      "",
      "- **In the browser:** the signed-in account owns the package.",
      "- **In the desktop app:** download attempts were refused.",
      "",
      "**What I need from you:** in Hub App, click your account icon, sign out, then sign back in with the same Google account you just used in the browser. Tell me when that's done.",
      "",
      "Then I'll do the rest without stopping:",
      "1. Download and check the package.",
      "2. Run the verification suite.",
    ].join("\n");

    const parsedFirst = extractResponseApprovalPrompt(replyWithWhatINeed);
    expect(parsedFirst).toMatchObject({
      kind: "waiting-on-you",
      question:
        "in Hub App, click your account icon, sign out, then sign back in with the same Google account you just used in the browser. Tell me when that's done.",
    });
    expect(parsedFirst?.context).toContain("**What I need from you:**");
    expect(hasResponseWaitingOnPerson(replyWithWhatINeed)).toBe(true);

    const replyWithWaitingStep = [
      "I closed the browser tab I had opened.",
      "",
      "The work is still waiting on one step from you: in Hub App, sign out, then sign back in with the Google account you used in the browser. Tell me when you've done it and I'll download the package and carry on.",
      "",
      "AGENT_STOP",
    ].join("\n");

    const parsedSecond = extractResponseApprovalPrompt(replyWithWaitingStep);
    expect(parsedSecond).toMatchObject({
      kind: "waiting-on-you",
      question:
        "in Hub App, sign out, then sign back in with the Google account you used in the browser. Tell me when you've done it and I'll download the package and carry on.",
    });
    expect(parsedSecond?.context).toContain("The work is still waiting on one step from you:");
    expect(parsedSecond?.context).not.toContain("AGENT_STOP");
    expect(hasResponseWaitingOnPerson(replyWithWaitingStep)).toBe(true);
  });

  it.each([
    [
      "**Needs you:** Approve the two-factor prompt on your phone.",
      "Approve the two-factor prompt on your phone.",
    ],
    [
      "**Action needed from you:** Re-open Hub App and switch accounts.",
      "Re-open Hub App and switch accounts.",
    ],
    [
      "I need you to approve the keychain prompt on Studio Mac.",
      "I need you to approve the keychain prompt on Studio Mac.",
    ],
    ["This is blocked on you: confirm the billing address.", "confirm the billing address."],
    [
      "Open Hub App and sign back in with your primary account. Tell me when that's done.",
      "Open Hub App and sign back in with your primary account. Tell me when that's done.",
    ],
    [
      "Click Approve on your phone. Let me know once you're signed back in.",
      "Click Approve on your phone. Let me know once you're signed back in.",
    ],
  ])("captures human-needed handoff %s", (status, question) => {
    const context = `Setup paused.\n\n${status}`;
    expect(extractResponseApprovalPrompt(`${context}\n\nAGENT_STOP`)).toEqual({
      kind: "waiting-on-you",
      question,
      context,
    });
    expect(hasResponseWaitingOnPerson(`${context}\n\nAGENT_STOP`)).toBe(true);
  });

  it("captures a standalone 'What I need from you:' heading followed by a list", () => {
    const reply = "**What I need from you:**\n\n1. Open Hub App.\n2. Sign out and back in.";
    const parsed = extractResponseApprovalPrompt(reply);
    expect(parsed).toEqual({
      kind: "waiting-on-you",
      question: "1. Open Hub App. 2. Sign out and back in.",
      context: reply,
    });
  });

  it("captures '## One decision for you' and similar decision/question headings as Waiting on you", () => {
    const reply = [
      "The package changes are ready.",
      "",
      "## One decision for you",
      "",
      "Do you want the default asset bundled with no download at all? Third-party assets cannot be bundled.",
      "",
      "- **Keep as is:** one free download, then import.",
      "- **Bundle an original asset:** ship a built-in one in the package out of the box.",
      "",
      "AGENT_STOP",
    ].join("\n");

    const parsed = extractResponseApprovalPrompt(reply);
    expect(parsed).not.toBeNull();
    expect(parsed?.kind).toBe("waiting-on-you");
    expect(parsed?.question).toBe("Do you want the default asset bundled with no download at all?");
    expect(parsed?.context).toContain("## One decision for you");
    expect(parsed?.context).toContain("- **Keep as is:**");
    expect(parsed?.context).toContain("- **Bundle an original asset:**");
    expect(parsed?.context).not.toContain("AGENT_STOP");
    expect(hasResponseWaitingOnPerson(reply)).toBe(true);
    expect(isLiveResponseApprovalPrompt(parsed!)).toBe(true);

    for (const heading of [
      "**One decision for you:**",
      "## Decisions for you",
      "## Quick question for you",
      "## One step from you",
    ]) {
      const sample = `${heading}\n\nPick option A or option B.`;
      expect(extractResponseApprovalPrompt(sample)?.kind).toBe("waiting-on-you");
      expect(hasResponseWaitingOnPerson(sample)).toBe(true);
    }

    for (const nonPrompt of [
      "I made one decision for you and picked option A.",
      "One decision for you simplified the build pipeline.",
    ]) {
      expect(extractResponseApprovalPrompt(nonPrompt)).toBeNull();
      expect(hasResponseWaitingOnPerson(nonPrompt)).toBe(false);
    }
  });

  it("nudges for a Your call heading and keeps the choices below it", () => {
    const reply = [
      "The build passed.",
      "",
      "**Your call: two demo checks (changing them would change the approved look)**",
      "",
      "- **Flight:** tune the tutorial threshold.",
      "- **Texture:** regenerate the terrain colors.",
    ].join("\n");
    const prompt = extractResponseApprovalPrompt(reply);
    expect(prompt?.kind).toBe("waiting-on-you");
    expect(prompt?.context).toContain("**Texture:** regenerate the terrain colors.");
    expect(prompt && isLiveResponseApprovalPrompt(prompt)).toBe(true);
    expect(extractResponseApprovalPrompt("Your call with the team is at noon.")).toBeNull();
  });

  it("nudges for a Please confirm request with no question mark", () => {
    const reply = [
      "I replied to the battery text and moved the morning check to 9:45.",
      "",
      "**Please confirm:** last night's check says not to text the vendor unless you've lifted that rule. I sent the reply anyway because you'd texted him yourself. If the rule still stands, tell me and I'll stop.",
      "",
      "AGENT_STOP",
    ].join("\n");
    const prompt = extractResponseApprovalPrompt(reply);
    expect(prompt?.kind).toBe("waiting-on-you");
    expect(prompt?.question.startsWith("last night's check says not to text")).toBe(true);
    expect(hasResponseWaitingOnPerson(reply)).toBe(true);

    for (const text of [
      "Please confirm if you want me to:\n1. Push the branch.\n2. Cut the release.",
      "Please approve the migration plan before I run it.",
      "Please decide which of the two layouts ships.",
      "Confirmation needed: the vendor's new price is 12% higher.",
      "## Confirm\n\nThe staging database will be wiped.",
    ]) {
      expect(extractResponseApprovalPrompt(text)?.kind).toBe("waiting-on-you");
    }
    for (const text of [
      "Confirmed: the build passes on both machines.",
      "I asked the vendor to please confirm the delivery address.",
      "The tests confirm: the cache is warm.",
      "Once you're back, you can confirm the layout yourself.",
    ]) {
      expect(extractResponseApprovalPrompt(text)?.kind).not.toBe("waiting-on-you");
    }
  });

  it("ignores Waiting on you when it is quoted, code, polite closing, or negated", () => {
    for (const text of [
      "> Waiting on you: upload the spreadsheet.",
      "```\nWaiting on you: upload the spreadsheet.\n```",
      "I'm not waiting on you for anything.",
      "The build is not blocked on you.",
      "I don't need you to do anything else.",
      "Still waiting on the build, unchanged:",
      'The example says "Waiting on your call."',
      'The example says "(still waiting on your approval for that fix)."',
      "The build is running (still waiting on the test run).",
      "The draft is ready (no longer waiting on your approval).",
      "Waiting on your agent to finish.",
      "Waiting on the test run.",
      "You still owe nothing for the booking.",
      "**You still need** no additional approval.",
      'The email says "You still owe us the deposit."',
      "> You still need to upload the spreadsheet.",
      "All fixes are complete and verified. Let me know if you need anything else.",
      "The refactor is merged. Let me know if you'd like any follow-up changes.",
      "Done! Let me know when you want to start phase 2.",
      "Tell me if anything looks off.",
      "The CLI needs you to pass --target when cross-compiling.",
      "This API needs your token in the Authorization header.",
    ]) {
      expect(extractResponseApprovalPrompt(text)).toBeNull();
      expect(hasResponseWaitingOnPerson(text)).toBe(false);
    }
    // Ordinary questions do not trigger hasResponseWaitingOnPerson (only explicit waiting-on-you / sign-in)
    expect(hasResponseWaitingOnPerson("Should I continue to step 2?")).toBe(false);
  });

  it("omits the waiting status prefix from a question on the same line", () => {
    const context = "The report is drafted.\n\n**Waiting on you:** Can you upload the spreadsheet?";
    expect(extractResponseApprovalPrompt(context)).toEqual({
      kind: "waiting-on-you",
      question: "Can you upload the spreadsheet?",
      context,
    });
  });

  it("captures the previous prose paragraph, draft list, and closing question before AGENT_STOP", () => {
    const reply = [
      "Earlier background paragraph from the top of the analysis.",
      "",
      "The remaining balance is the employer contribution. Under standard rules, a missed deduction usually means a make-up deposit is owed too. I have not checked that against your plan documents yet.",
      "",
      "I'd send these two messages:",
      "",
      '1. "That makes sense"',
      '2. "Will the employer portion get caught up before it resumes"',
      "",
      'Or I can just reply "Ok" and drop it. Which do you want?',
      "",
      "AGENT_STOP",
    ].join("\n");

    const result = extractResponseApprovalPrompt(reply);
    expect(result).not.toBeNull();
    expect(result?.question).toBe("Which do you want?");
    expect(result?.context).not.toContain("Earlier background paragraph");
    expect(result?.context).toContain("The remaining balance is the employer contribution.");
    expect(result?.context).toContain("I'd send these two messages:");
    expect(result?.context).toContain('1. "That makes sense"');
    expect(result?.context).toContain('Or I can just reply "Ok" and drop it. Which do you want?');
    expect(result?.context).not.toContain("AGENT_STOP");
  });

  it("captures only the previous paragraph and question paragraph for multi-paragraph prose", () => {
    const reply = [
      "First paragraph with unrelated setup.",
      "",
      "Second paragraph explaining the migration risk on staging.",
      "",
      "Should I go ahead and apply the migration now?",
    ].join("\n");

    const result = extractResponseApprovalPrompt(reply);
    expect(result).toEqual({
      question: "Should I go ahead and apply the migration now?",
      context: [
        "Second paragraph explaining the migration risk on staging.",
        "",
        "Should I go ahead and apply the migration now?",
      ].join("\n"),
    });
  });

  it("captures single-paragraph questions in full", () => {
    const result = extractResponseApprovalPrompt(
      "Do you want me to deploy the release to staging?",
    );
    expect(result).toEqual({
      question: "Do you want me to deploy the release to staging?",
      context: "Do you want me to deploy the release to staging?",
    });
  });

  it("captures a user-directed question followed by options list and a short waiting note", () => {
    const reply = [
      "Staging is pinned to build 42 while production is on build 43.",
      "",
      "How would you like to proceed?",
      "",
      "1. Roll staging forward to build 43",
      "2. Keep staging pinned for now",
      "",
      "Let me know and I'll handle it.",
    ].join("\n");

    const result = extractResponseApprovalPrompt(reply);
    expect(result).not.toBeNull();
    expect(result?.question).toBe("How would you like to proceed?");
    expect(result?.context).toContain("Staging is pinned to build 42");
    expect(result?.context).toContain("1. Roll staging forward to build 43");
    expect(result?.context).toContain("2. Keep staging pinned for now");
  });

  it("captures a question inside the final paragraph when followed by a brief waiting cue", () => {
    const reply = [
      "The vendor quoted $320 with two-day shipping.",
      "",
      "Want me to place the order now? I'll hold off until you confirm.",
    ].join("\n");

    const result = extractResponseApprovalPrompt(reply);
    expect(result).not.toBeNull();
    expect(result?.question).toBe("Want me to place the order now?");
    expect(result?.context).toContain("The vendor quoted $320");
    expect(result?.context).toContain("Want me to place the order now?");
  });

  it.each([
    " I’ll keep running the checks while you decide.",
    "\n\n*(The nightly build is still on schedule.)*",
    "\n\n## Completed checks\n\nThe smoke tests passed. The full build is still running.",
    "\n\nThe smoke tests passed. Is the report useful for the archive?",
  ])("keeps a draft and its approval question followed by %j", (tail) => {
    const question = "Want me to read the draft aloud and send it as-is, or adjust anything first?";
    const draft = "> We can proceed with the shorter version after reviewing the draft.";
    const context = `${draft}\n\n${question}`;
    expect(extractResponseApprovalPrompt(`${context}${tail}\n\nAGENT_STOP`)).toEqual({
      question,
      context,
    });
  });

  it("keeps inline options after a decision question and omits the progress update", () => {
    const question = "Which version do you prefer?";
    const options = "1. Short draft\n2. Full draft";
    expect(
      extractResponseApprovalPrompt(
        `${question} I’ll keep checking both.\n${options}\n\nThe test suite passed.`,
      ),
    ).toEqual({ question, context: `${question}\n${options}` });
  });

  it("captures a question followed immediately on the next line by numbered options or a waiting note", () => {
    const withOptions = [
      "Staging is pinned to build 42 while production is on build 43.",
      "",
      "Which option do you want?",
      "1. Roll staging forward",
      "2. Stay pinned for now",
    ].join("\n");
    const parsedOptions = extractResponseApprovalPrompt(withOptions);
    expect(parsedOptions).not.toBeNull();
    expect(parsedOptions?.question).toBe("Which option do you want?");
    expect(parsedOptions?.context).toContain("Staging is pinned to build 42");
    expect(parsedOptions?.context).toContain("1. Roll staging forward");

    const withNextLineWait = [
      "The vendor quoted $320 with two-day shipping.",
      "",
      "Want me to place the order?",
      "Let me know and I'll submit it right away.",
    ].join("\n");
    const parsedWait = extractResponseApprovalPrompt(withNextLineWait);
    expect(parsedWait).not.toBeNull();
    expect(parsedWait?.question).toBe("Want me to place the order?");
    expect(parsedWait?.context).toContain("The vendor quoted $320");
  });

  it("handles a user-directed question ending with a quoted question draft", () => {
    const reply = [
      "They confirmed the delivery window moved to Tuesday.",
      "",
      'Should I send "Can you confirm the updated invoice total?"',
    ].join("\n");

    const result = extractResponseApprovalPrompt(reply);
    expect(result).not.toBeNull();
    expect(result?.context).toContain('Should I send "Can you confirm the updated invoice total?"');
  });

  it("captures 'Let me know if you want me to...' offers even when followed by a status summary", () => {
    const draft = "> We can keep the shorter release note and ship the fix today.";
    const offer =
      "Let me know if you want me to run Option 1 through the checklist and post it, or post Option 2 as-is.";
    const reply = [
      draft,
      "",
      offer,
      "",
      "**Today's completed checks**",
      "- Build queue moved forward",
      "- Smoke tests passed",
    ].join("\n");

    const parsed = extractResponseApprovalPrompt(reply);
    expect(parsed).toEqual({
      question: offer,
      context: `${draft}\n\n${offer}`,
    });
    expect(isLiveResponseApprovalPrompt(parsed!)).toBe(true);
  });

  it.each([
    "Let me know if you'd like me to publish the draft.",
    "Let me know whether you want me to merge it or wait for QA.",
    "Just let me know if you want me to adjust anything first, or send it as-is.",
    "Tell me if you want me to deploy to staging.",
    "Say the word if you want me to push the release.",
    "Let me know if I should run the migration now.",
    "Let me know which option you want.",
    "Let me know how you'd like to proceed.",
    "If you want me to post Option 2, just let me know.",
  ])("captures declarative approval offer %j as a live approval prompt", (offer) => {
    const context = `Both drafts are ready.\n\n${offer}`;
    const parsed = extractResponseApprovalPrompt(context);
    expect(parsed).toEqual({
      question: offer,
      context,
    });
    expect(isLiveResponseApprovalPrompt(parsed!)).toBe(true);
  });

  it("captures a declarative choice offer followed by an options list", () => {
    const reply = [
      "Both drafts are ready.",
      "",
      "Let me know which option you want me to run:",
      "1. Run Option 1 through review",
      "2. Post Option 2 as-is",
    ].join("\n");

    const parsed = extractResponseApprovalPrompt(reply);
    expect(parsed).toEqual({
      question: "Let me know which option you want me to run:",
      context: reply,
    });
    expect(isLiveResponseApprovalPrompt(parsed!)).toBe(true);
  });

  it("ignores polite 'let me know' closings and quoted approval offers", () => {
    for (const text of [
      "All done! Let me know if you want me to do anything else.",
      "Everything is pushed. Let me know if you want me to change anything.",
      "All set. If you want me to adjust anything, just let me know.",
      "The report is ready. Let me know what you think.",
      "The redesign is live. Let me know how you like the new layout.",
      "> Let me know if you want me to post Option 2.",
      'The template says "Let me know if you want me to post Option 2."',
      "```\nLet me know if you want me to post Option 2.\n```",
    ]) {
      expect(extractResponseApprovalPrompt(text)).toBeNull();
    }
  });

  it("does NOT trigger on completed work, URLs, inline code, code blocks, or rhetorical headings", () => {
    expect(
      extractResponseApprovalPrompt("All tasks are complete and verified.\n\nAGENT_STOP"),
    ).toBeNull();

    expect(
      extractResponseApprovalPrompt(
        "I checked https://example.com/items?id=42&view=full and everything looks healthy.",
      ),
    ).toBeNull();

    expect(
      extractResponseApprovalPrompt("Use `status ? 'ok' : 'err'` when formatting rows."),
    ).toBeNull();

    expect(extractResponseApprovalPrompt("```ts\nconst next = ready ? 1 : 0;\n```")).toBeNull();

    expect(
      extractResponseApprovalPrompt(
        "## What changed?\n\n- Fixed header alignment\n- Added regression coverage",
      ),
    ).toBeNull();

    expect(
      extractResponseApprovalPrompt(
        "Why did the build fail? Because the lockfile was stale. I regenerated it and all 24 tests pass.",
      ),
    ).toBeNull();

    expect(extractResponseApprovalPrompt('They asked "Are you free tomorrow?"')).toBeNull();
    expect(
      extractResponseApprovalPrompt('The draft says "Should I send it?" I’ll update the draft.'),
    ).toBeNull();
    expect(
      extractResponseApprovalPrompt(
        "The original draft said:\n> Can you approve it?\nI revised it.",
      ),
    ).toBeNull();
  });
});

describe("responseApprovalPrompt helpers", () => {
  it("builds question payloads, parses answers, and opts out of Agent-mode auto-answering", () => {
    const requestId = responseApprovalRequestId("assistant:msg-1");
    expect(isResponseApprovalRequestId(requestId)).toBe(true);
    expect(isResponseApprovalRequestId("action-approval:1")).toBe(false);

    const prompt = {
      messageId: "assistant:msg-1",
      question: "Which do you want?",
      context: "Draft one or draft two.\n\nWhich do you want?",
    };
    const question = buildResponseApprovalQuestion(prompt);
    expect(isResponseApprovalQuestion(question)).toBe(true);
    expect(question.header).toBe("Waiting for approval");
    expect(question.question).toBe(prompt.context);

    const payload = {
      requestId,
      questions: [question],
      responseApproval: prompt,
    };
    expect(parseResponseApprovalPrompt(payload)).toEqual(prompt);
    // Agent mode must never auto-answer a prompt captured from an assistant's
    // reply to the human.
    expect(agentModeAnswersForRequest(payload)).toBeNull();

    expect(
      responseApprovalAnswerFromUnknown({
        [RESPONSE_APPROVAL_QUESTION_ID]: RESPONSE_APPROVAL_APPROVE_CHOICE,
      }),
    ).toEqual({ status: "approved" });
    expect(
      responseApprovalAnswerFromUnknown({
        [RESPONSE_APPROVAL_QUESTION_ID]: RESPONSE_APPROVAL_DISMISS_CHOICE,
      }),
    ).toEqual({ status: "dismissed" });
    expect(
      responseApprovalAnswerFromUnknown({
        [RESPONSE_APPROVAL_QUESTION_ID]: "Go with option 2",
      }),
    ).toEqual({ status: "reply", text: "Go with option 2" });
    expect(responseApprovalAnswerFromUnknown({})).toEqual({ status: "dismissed" });
  });

  it("builds response-request nudge prompts with available card tools and false-positive dismissal guidance", () => {
    const nudgeId = responseRequestNudgeMessageId("assistant:msg-42");
    expect(isResponseRequestNudgeMessageId(nudgeId)).toBe(true);
    expect(isResponseRequestNudgeMessageId("user:msg-42")).toBe(false);

    const projectPrompt = buildResponseRequestNudgePrompt({
      detectedKind: "question",
      excerpt: "Let me know if you want Option 1 or Option 2.",
      agentMode: false,
      isCustomAgent: false,
    });
    expect(projectPrompt).toContain("AskUserQuestion");
    expect(projectPrompt).toContain("ask_user_question");
    expect(projectPrompt).toContain("fall back to the Solla host tool");
    expect(projectPrompt).toContain("request_action_approval");
    expect(projectPrompt).toContain("preview_request_credentials");
    expect(projectPrompt).toContain("recommend_contact_change");
    expect(projectPrompt).toContain("false positive");
    expect(projectPrompt).not.toContain("report_blocker");
    expect(projectPrompt).not.toContain("AGENT_STOP");

    const customAgentPrompt = buildResponseRequestNudgePrompt({
      detectedKind: "sign-in",
      excerpt: "Please sign in to Acme.",
      agentMode: true,
      isCustomAgent: true,
    });
    expect(customAgentPrompt).toContain("sign-in request");
    expect(customAgentPrompt).toContain("report_blocker");
    expect(customAgentPrompt).toContain("AGENT_STOP");
  });
});
