// @vitest-environment happy-dom

import type {
  EnvironmentId,
  ProjectId,
  ThreadId,
  VibeItem,
  VibeItemId,
  VibeItemQuestion,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  respond: vi.fn(),
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => fixture.respond,
}));

vi.mock("../../state/threads", () => ({
  threadEnvironment: { respondToUserInput: { _tag: "respondToUserInput" } },
}));

vi.mock("../chat/AgentModeAutoAnswerCountdown", () => ({
  useAgentModeAutoAnswer: () => null,
  useAgentModeAutoAnswerHold: () => ({ markActive: () => undefined, cardProps: {} }),
  AgentModeAutoAnswerCountdown: () => null,
}));

import { VibeItemQuestionChip, VibeItemQuestionsSection } from "./VibeItemQuestions";

const environmentId = "env-1" as EnvironmentId;
const threadId = "vibe-item:item-1:abcd" as ThreadId;

const question = (overrides: Partial<VibeItemQuestion> = {}): VibeItemQuestion => ({
  threadId,
  requestId: "request-1",
  role: "builder",
  askedAt: "2026-12-16T10:00:00.000Z",
  questions: [
    {
      id: "decision",
      header: "Scratch folder",
      question: "May I use a second scratch folder for the matrix runs?",
      options: [
        { label: "Keep everything in the checkout (Recommended)", description: "" },
        { label: "Use the second folder", description: "Writes outside the checkout" },
      ],
      multiSelect: false,
    },
  ],
  waitingOn: "owner",
  ownerReason: "write-scope",
  ...overrides,
});

const item = (openQuestions: ReadonlyArray<VibeItemQuestion>): VibeItem =>
  ({
    itemId: "item-1" as VibeItemId,
    projectId: "project-1" as ProjectId,
    title: "Matrix runs",
    status: "working",
    openQuestions,
  }) as unknown as VibeItem;

const mounted: Array<() => void> = [];

async function render(element: ReactElement) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  mounted.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  return container;
}

const answerButton = (container: HTMLElement) =>
  [...container.querySelectorAll("button")].find((button) =>
    ["Answer", "Sending…", "Sent"].includes(button.textContent ?? ""),
  );

beforeEach(() => {
  fixture.respond.mockReset();
  fixture.respond.mockResolvedValue({ _tag: "Success", value: { sequence: 1 } });
});

afterEach(() => {
  for (const unmount of mounted.splice(0)) unmount();
});

describe("VibeItemQuestionsSection", () => {
  it("shows the full question and answers the same request in the role's chat", async () => {
    const container = await render(
      <VibeItemQuestionsSection environmentId={environmentId} item={item([question()])} />,
    );
    expect(container.textContent).toContain("The Builder asked");
    expect(container.textContent).toContain("Waiting on you");
    expect(container.textContent).toContain(
      "May I use a second scratch folder for the matrix runs?",
    );
    expect(answerButton(container)?.disabled).toBe(true);

    const option = container.querySelectorAll<HTMLInputElement>("input[type=radio]")[1]!;
    await act(async () => option.click());
    expect(answerButton(container)?.disabled).toBe(false);
    await act(async () => answerButton(container)!.click());

    expect(fixture.respond).toHaveBeenCalledTimes(1);
    expect(fixture.respond).toHaveBeenCalledWith({
      environmentId,
      input: { threadId, requestId: "request-1", answers: { decision: "Use the second folder" } },
    });
    // The form stays shut until the board drops the answered card: no second answer.
    expect(answerButton(container)?.textContent).toBe("Sent");
    expect(answerButton(container)?.disabled).toBe(true);
  });

  it("reopens a sent answer whose card stays open, and resends it under its own command id", async () => {
    vi.useFakeTimers();
    try {
      const container = await render(
        <VibeItemQuestionsSection environmentId={environmentId} item={item([question()])} />,
      );
      const option = container.querySelector<HTMLInputElement>("input[type=radio]")!;
      await act(async () => option.click());
      await act(async () => answerButton(container)!.click());
      expect(answerButton(container)?.textContent).toBe("Sent");
      // The card is still on the board well after the answer went out.
      await act(async () => {
        vi.advanceTimersByTime(20_000);
      });
      expect(answerButton(container)?.textContent).toBe("Answer");
      expect(container.querySelector("[role=alert]")?.textContent).toContain(
        "has not taken that answer yet",
      );
      await act(async () => answerButton(container)!.click());
      expect(fixture.respond).toHaveBeenCalledTimes(2);
      // The first send shares the chat's command id; a resend must not be deduplicated away.
      expect(fixture.respond.mock.calls[0]?.[0].input.commandId).toBeUndefined();
      expect(fixture.respond.mock.calls[1]?.[0].input.commandId).toContain("vibe-board:1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends a typed answer instead of a choice", async () => {
    const container = await render(
      <VibeItemQuestionsSection environmentId={environmentId} item={item([question()])} />,
    );
    const textarea = container.querySelector("textarea")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(textarea, "Use the runner's temp folder instead.");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => answerButton(container)!.click());
    expect(fixture.respond).toHaveBeenCalledWith({
      environmentId,
      input: {
        threadId,
        requestId: "request-1",
        answers: { decision: "Use the runner's temp folder instead." },
      },
    });
  });

  it("re-opens the form with the reason when the answer could not be sent", async () => {
    fixture.respond.mockResolvedValue({
      _tag: "Failure",
      cause: Cause.fail(new Error("The chat is gone.")),
    });
    const container = await render(
      <VibeItemQuestionsSection environmentId={environmentId} item={item([question()])} />,
    );
    const option = container.querySelector<HTMLInputElement>("input[type=radio]")!;
    await act(async () => option.click());
    await act(async () => answerButton(container)!.click());
    expect(answerButton(container)?.textContent).toBe("Answer");
    expect(container.querySelector("[role=alert]")).not.toBeNull();
  });

  it("points to the chat for a card the board cannot answer", async () => {
    const container = await render(
      <VibeItemQuestionsSection
        environmentId={environmentId}
        item={item([
          question({
            requestId: "credential:1",
            questions: [],
            answerInChat: true,
            ownerReason: "unsupported",
          }),
        ])}
      />,
    );
    expect(answerButton(container)).toBeUndefined();
    expect(container.textContent).toContain("The Builder is waiting for an answer in its chat.");
  });

  it("renders nothing without open questions", async () => {
    const container = await render(
      <VibeItemQuestionsSection environmentId={environmentId} item={item([])} />,
    );
    expect(container.textContent).toBe("");
  });
});

describe("a question asked after grading", () => {
  const late = question({
    role: "reviewer",
    threadId: "vibe-review:item-1" as ThreadId,
    askedAfterReviewRound: 1,
  });

  it("names its round, says the ticket is not waiting, and can still be answered", async () => {
    fixture.respond.mockResolvedValue({ _tag: "Success", value: undefined });
    const container = await render(
      <VibeItemQuestionsSection environmentId={environmentId} item={item([late])} />,
    );
    expect(container.textContent).toContain(
      "Asked after round 1 was graded. This ticket isn't waiting for it.",
    );
    expect(container.textContent).not.toContain("Waiting on you");
    await act(async () => {
      container.querySelector<HTMLElement>("[role=radio], input[type=radio], button")?.click();
    });
    await act(async () => answerButton(container)?.click());
    expect(fixture.respond).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ threadId: late.threadId, requestId: late.requestId }),
      }),
    );
  });

  it("stays off the tag that says a ticket is waiting on you", async () => {
    const only = await render(<VibeItemQuestionChip item={item([late])} />);
    const tag = only.querySelector("[data-waiting-on]");
    expect(tag?.getAttribute("data-waiting-on")).toBe("nothing");
    expect(tag?.getAttribute("aria-label")).toContain("after grading round 1");
    // A question that does hold the ticket still wins.
    const both = await render(<VibeItemQuestionChip item={item([question(), late])} />);
    const waiting = both.querySelector("[data-waiting-on]");
    expect(waiting?.getAttribute("data-waiting-on")).toBe("owner");
    expect(waiting?.getAttribute("aria-label")).toContain("The Builder asked");
  });
});

describe("VibeItemQuestionChip", () => {
  it("says whether the question waits on the owner or on Agent mode", async () => {
    const owner = await render(<VibeItemQuestionChip item={item([question()])} />);
    expect(owner.textContent).toBe("Question");
    expect(owner.querySelector("[data-waiting-on]")?.getAttribute("data-waiting-on")).toBe("owner");
    const auto = await render(
      <VibeItemQuestionChip
        item={item([question({ waitingOn: "auto-answer", role: "reviewer" })])}
      />,
    );
    expect(auto.querySelector("[data-waiting-on]")?.getAttribute("data-waiting-on")).toBe(
      "auto-answer",
    );
    expect(auto.querySelector("[aria-label]")?.getAttribute("aria-label")).toContain(
      "The Reviewer asked",
    );
  });
});
