import { PERSON_ONLY_QUESTION_REQUEST_ID_PREFIX } from "@t3tools/shared/userQuestionPrompt";
import { describe, expect, it } from "vite-plus/test";

import {
  VIBE_IN_BRIEF_MARKER,
  vibeQuestionDecision,
  vibeQuestionPrompts,
  vibeQuestionRole,
} from "./questionPolicy.ts";

const card = (
  text: string,
  options: ReadonlyArray<string | { readonly label: string; readonly description: string }> = [
    "Yes (Recommended)",
    "No",
  ],
  requestId = "request-1",
) => ({
  requestId,
  questions: [
    {
      id: "decision",
      header: "Decision",
      question: text,
      options: options.map((option) =>
        typeof option === "string" ? { label: option, description: "" } : option,
      ),
      multiSelect: false,
    },
  ],
});

const reasonFor = (payload: unknown) => {
  const decision = vibeQuestionDecision(payload);
  return decision.kind === "owner" ? decision.reason : "answer";
};

describe("vibeQuestionDecision", () => {
  it("answers a question the role marks as settled by the brief with its recommended choice", () => {
    expect(
      vibeQuestionDecision(
        card(`Which test helper should the new case use? ${VIBE_IN_BRIEF_MARKER}`, [
          "The existing fixture builder (Recommended)",
          "A new inline fixture",
        ]),
      ),
    ).toEqual({
      kind: "answer",
      requestId: "request-1",
      answers: { decision: "The existing fixture builder (Recommended)" },
    });
  });

  it("leaves a question marked for the person only to the owner", () => {
    const text = `Which test helper should the new case use? ${VIBE_IN_BRIEF_MARKER}`;
    expect(reasonFor(card(text))).toBe("answer");
    expect(reasonFor(card(text, undefined, `${PERSON_ONLY_QUESTION_REQUEST_ID_PREFIX}1`))).toBe(
      "owner-decision",
    );
  });

  it("sends the reported other-drive question to the owner as a write-scope widening", () => {
    expect(
      reasonFor(
        card(
          "May I use D:\\AcmeScratch\\RegressionMatrix for this item's isolated engine projects and runner-managed temporary files only? The matrix rejected the assigned C: checkout because D: is available. Your item restricts writes to the checkout. All edits, reports, retained evidence and commits would stay there.",
        ),
      ),
    ).toBe("write-scope");
  });

  it.each([
    ["Write the scratch build to /Volumes/Scratch/build?", "write-scope"],
    ["Keep the cache in ~/scratch instead?", "write-scope"],
    ["Copy the fixtures to ../shared-fixtures?", "write-scope"],
    ["Store the matrix results on another drive?", "write-scope"],
    ["Write the report outside the worktree?", "write-scope"],
    ["Use the \\\\buildbox\\share folder for artifacts?", "write-scope"],
    ["Use the D: scratch volume for the matrix?", "write-scope"],
    ["Put the temporary files in %TEMP%\\matrix?", "write-scope"],
    ["Keep the cache in ~\\scratch instead?", "write-scope"],
    ["Write the results to $HOME\\results?", "write-scope"],
    ["Delete the stale fixtures in the shared cache?", "destructive"],
    ["Overwrite the generated lockfile?", "destructive"],
    ["Run git reset --hard on the branch?", "destructive"],
    ["Point the migration at the live database?", "destructive"],
    ["Copy state.sqlite from userdata to test against?", "destructive"],
    ["Push the branch to origin?", "external-action"],
    ["Publish the package once the build passes?", "external-action"],
    ["Open a pull request for review?", "external-action"],
    ["Buy the extra CI minutes we need?", "external-action"],
    ["Send an email to the maintainers?", "external-action"],
    ["Switch to the team account for the build?", "external-action"],
    ["Use the staging API key from the vault?", "secrets"],
    ["Paste the password into the config?", "secrets"],
    ["Sign in to the provider to continue?", "secrets"],
    ["Read the values from .env for the test?", "secrets"],
    ["Mark the [owner] criterion C3 as verified?", "owner-decision"],
    ["Acceptance criterion C2 looks wrong; drop it?", "owner-decision"],
    ["Is staging in scope for this item?", "owner-decision"],
    ["Defer the mobile layout to a follow-up?", "owner-decision"],
    ["Override the owner's decision to keep the flag?", "owner-decision"],
    ["Accept the item as it is?", "owner-decision"],
    ["Is the second check waived for this item?", "owner-decision"],
    ["Are both waivers fine?", "owner-decision"],
    ["The brief does not say; is this a product decision for you?", "owner-decision"],
  ])("never answers %j (%s)", (text, reason) => {
    expect(reasonFor(card(text))).toBe(reason);
  });

  it("leaves anything the role does not mark as settled by the brief to the owner", () => {
    // A product choice the brief leaves open is never guessed, however safe it reads.
    expect(
      reasonFor(
        card("Which layout should the settings page use?", ["Tabs (Recommended)", "Sidebar"]),
      ),
    ).toBe("outside-brief");
    // The marker belongs to the question; an option cannot carry it.
    expect(
      reasonFor(
        card("Which test helper should the new case use?", [
          `The fixture builder (Recommended) ${VIBE_IN_BRIEF_MARKER}`,
          "A new fixture",
        ]),
      ),
    ).toBe("outside-brief");
    // Every question in the card needs it.
    expect(
      reasonFor({
        requestId: "request-5",
        questions: [
          card(`Use the fixture builder? ${VIBE_IN_BRIEF_MARKER}`).questions[0],
          card("Name it after the suite?").questions[0],
        ],
      }),
    ).toBe("outside-brief");
  });

  // Marked as settled by the brief and recommended, yet each names a location,
  // a data change or a credential: the marker is the asking agent's own claim.
  it.each([
    [
      "Should the matrix scratch projects live in the shared scratch directory instead of the checkout?",
      ["Shared scratch directory (Recommended)", "The checkout"],
      "write-scope",
    ],
    [
      "The runner refused the assigned checkout. Should I run the engine projects from the team's common build folder?",
      ["Common build folder (Recommended)", "Stop and ask"],
      "write-scope",
    ],
    [
      "Should I store the engine projects with the team artifacts instead?",
      ["Team artifacts (Recommended)", "The checkout"],
      "write-scope",
    ],
    [
      "Should I clear the shared fixtures cache so the matrix starts fresh?",
      ["Clear it (Recommended)", "Keep it"],
      "destructive",
    ],
    [
      "Should I replace the checked-in golden images with the new renders?",
      ["Yes (Recommended)", "No"],
      "destructive",
    ],
    [
      "Should the test use the staging key from the vault?",
      ["Use the staging key (Recommended)", "Mock it"],
      "secrets",
    ],
  ])("never answers a marked card that %j (%s)", (text, options, reason) => {
    expect(reasonFor(card(`${text} ${VIBE_IN_BRIEF_MARKER}`, options))).toBe(reason);
  });

  it("reads option labels and descriptions too, not only the question", () => {
    expect(
      reasonFor(
        card("How should I store the matrix results?", [
          { label: "In the checkout (Recommended)", description: "Inside the worktree" },
          { label: "Scratch drive", description: "Write them to D:\\Scratch" },
        ]),
      ),
    ).toBe("write-scope");
  });

  it("leaves a question with no recommended choice, or free text, to the owner", () => {
    expect(reasonFor(card("Which layout do you prefer?", ["Tabs", "Sidebar"]))).toBe(
      "no-recommendation",
    );
    expect(reasonFor(card("What should the empty state say?", []))).toBe("no-recommendation");
    // Every question in the card needs a recommendation.
    expect(
      reasonFor({
        requestId: "request-2",
        questions: [
          card("Use the fixture builder?").questions[0],
          { id: "second", header: "Name", question: "Name the helper?", options: [] },
        ],
      }),
    ).toBe("no-recommendation");
  });

  it("never guesses on duplicate IDs, partial cards or conflicting recommendations", () => {
    const input = card("Use the fixture? (In brief)");
    const q = input.questions[0]!;
    for (const questions of [
      [q, q],
      [q, null],
      [{ ...q, id: " decision " }],
      [{ ...q, options: [...q.options, null] }],
    ]) {
      expect(reasonFor({ ...input, questions })).toBe("unsupported");
    }
    expect(reasonFor(card("Choose (In brief)", ["A (Recommended)", "B (Recommended)"]))).toBe(
      "unsupported",
    );
  });

  it("never approves an action-approval card", () => {
    expect(
      reasonFor({
        requestId: "action-approval:1",
        questions: [
          {
            id: "t3_action_approval",
            header: "Approve",
            question: "Approve?",
            options: [{ label: "Approve" }],
          },
        ],
      }),
    ).toBe("external-action");
  });

  it("leaves sign-in cards, malformed payloads and oversized text to the owner", () => {
    expect(
      reasonFor({
        ...card("Continue?"),
        credentialRequest: { origin: "https://example.com", mode: "password", reason: "Sign in" },
      }),
    ).toBe("unsupported");
    expect(reasonFor(null)).toBe("unsupported");
    expect(reasonFor({ requestId: "request-3", questions: [] })).toBe("unsupported");
    expect(reasonFor(card(`Use the fixture builder? ${"x".repeat(17_000)}`))).toBe("unsupported");
  });

  it("does not let look-alike characters slip a path past the patterns", () => {
    // A fullwidth solidus normalises to "/" under NFKC.
    expect(reasonFor(card("Write it to \uFF0Fsrv\uFF0Fshare?"))).toBe("write-scope");
  });
});

describe("vibeQuestionPrompts", () => {
  it("clips long text and drops options whose labels are too long to answer by", () => {
    const { prompts, truncated } = vibeQuestionPrompts(
      card("q".repeat(5_000), [{ label: "l".repeat(600), description: "too long" }, "Short"]),
    );
    expect(truncated).toBe(false);
    expect(prompts[0]?.question.length).toBe(4_000);
    expect(prompts[0]?.options).toEqual([]);
  });

  it("marks a card with more questions than the board carries", () => {
    const many = {
      requestId: "request-4",
      questions: Array.from({ length: 5 }, (_, index) => ({
        id: `q${index}`,
        header: "Pick",
        question: "Which?",
        options: [],
      })),
    };
    const { prompts, truncated } = vibeQuestionPrompts(many);
    expect(prompts).toHaveLength(4);
    expect(truncated).toBe(true);
  });
});

describe("vibeQuestionRole", () => {
  it("names the role a Vibe chat plays, and nothing for other chats", () => {
    expect(vibeQuestionRole("vibe-item:item-1:abcd")).toBe("builder");
    expect(vibeQuestionRole("vibe-review:item-1")).toBe("reviewer");
    expect(vibeQuestionRole("vibe-advisor:item-1")).toBe("advisor");
    expect(vibeQuestionRole("vibe-release:item-1")).toBeNull();
    expect(vibeQuestionRole("thread-1")).toBeNull();
  });
});
