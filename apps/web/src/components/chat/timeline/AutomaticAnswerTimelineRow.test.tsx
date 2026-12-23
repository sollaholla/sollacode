// @vitest-environment happy-dom

import type { AutomaticAnswer } from "@t3tools/client-runtime/state/automatic-answers";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const respond = vi.hoisted(() => vi.fn());
vi.mock("../../../state/use-atom-command", () => ({ useAtomCommand: () => respond }));
vi.mock("../../../state/threads", () => ({ threadEnvironment: { respondToUserInput: {} } }));

import { AutomaticAnswerTimelineRow } from "./AutomaticAnswerTimelineRow";
import { TimelineRowCtx, type TimelineRowSharedState } from "./timelineContexts";

const environmentId = EnvironmentId.make("environment-1");
const threadId = ThreadId.make("thread-1");
const ctx = { threadRef: { environmentId, threadId } } as unknown as TimelineRowSharedState;

const target = {
  id: "target",
  header: "Target",
  question: "Which target ships first?",
  options: [
    { label: "Staging (Recommended)", description: "Safe" },
    { label: "Production", description: "Live" },
  ],
  multiSelect: false,
};
const checks = {
  id: "checks",
  header: "Checks",
  question: "Which checks run?",
  options: [
    { label: "Lint", description: "" },
    { label: "Tests", description: "" },
  ],
  multiSelect: true,
};
const answer = (overrides: Partial<AutomaticAnswer> = {}): AutomaticAnswer => ({
  requestId: "request-1",
  answered: [{ id: target.id, question: target.question, answer: "Staging (Recommended)" }],
  questions: [target],
  changed: false,
  ...overrides,
});

const mounted: Array<() => void> = [];
async function render(value: AutomaticAnswer) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <TimelineRowCtx value={ctx}>
        <AutomaticAnswerTimelineRow
          row={{
            kind: "automatic-answer",
            id: "row-1",
            createdAt: "2026-01-01T00:00:00.000Z",
            answer: value,
          }}
        />
      </TimelineRowCtx>,
    ),
  );
  let unmounted = false;
  const unmount = () => {
    if (unmounted) return;
    unmounted = true;
    act(() => root.unmount());
    container.remove();
  };
  mounted.push(unmount);
  const button = (name: string) =>
    [...container.querySelectorAll("button")].find(({ textContent }) => textContent === name);
  const click = (name: string) => act(async () => button(name)!.click());
  const pick = (index: number) =>
    act(async () => container.querySelectorAll<HTMLInputElement>("label input")[index]!.click());
  return { container, button, click, pick, unmount };
}

beforeEach(() => {
  respond.mockReset();
  respond.mockResolvedValue({ _tag: "Success", value: { sequence: 1 } });
});
afterEach(() => {
  for (const unmount of mounted.splice(0)) unmount();
  window.sessionStorage.clear();
});

it("says who answered, and sends the person's own choice in its place", async () => {
  const { container, button, click, pick } = await render(answer());
  expect(container.textContent).toContain("Answered automatically");
  expect(container.textContent).toContain("Staging (Recommended)");
  expect(button("Change answer")!.getAttribute("aria-expanded")).toBe("false");

  await click("Change answer");
  expect(button("Change answer")!.getAttribute("aria-expanded")).toBe("true");
  expect(button("Send answer")!.disabled).toBe(true);
  await pick(1);
  await click("Send answer");

  expect(respond.mock.calls).toEqual([
    [
      {
        environmentId,
        input: {
          threadId,
          requestId: "request-1",
          answers: { target: "Production" },
          changesAutomaticAnswer: true,
        },
      },
    ],
  ]);
  expect(container.querySelector("form")).toBeNull();
  expect(container.querySelector("[role=status]")!.textContent).toBe(
    "You sent your own answer afterwards.",
  );
  expect(document.activeElement).toBe(button("Change answer"));
});

it("changes only the questions the person answers", async () => {
  const { click, pick } = await render(answer({ questions: [target, checks] }));
  await click("Change answer");
  await pick(2);
  await pick(3);
  await click("Send answer");
  expect(respond.mock.calls[0]![0].input.answers).toEqual({ checks: ["Lint", "Tests"] });
});

it("keeps an unsent choice through a failure and through scrolling away", async () => {
  respond.mockResolvedValueOnce({
    _tag: "Failure",
    cause: Cause.fail(new Error("The computer is offline.")),
  });
  const first = await render(answer());
  await first.click("Change answer");
  await first.pick(1);
  await first.click("Send answer");
  expect(first.container.querySelector("[role=alert]")!.textContent).toBe(
    "Your answer was not sent: The computer is offline.",
  );
  first.unmount();

  const second = await render(answer());
  await second.click("Send answer");
  expect(respond).toHaveBeenCalledTimes(2);
  expect(respond.mock.calls[1]![0].input.answers).toEqual({ target: "Production" });
});

it("drops the draft on Cancel, and offers no change where the card was not kept", async () => {
  const first = await render(answer());
  await first.click("Change answer");
  await first.pick(1);
  await first.click("Cancel");
  await first.click("Change answer");
  expect(first.button("Send answer")!.disabled).toBe(true);

  const old = await render(answer({ questions: null, changed: true }));
  expect(old.button("Change answer")).toBeUndefined();
  expect(old.container.textContent).toContain("You sent your own answer afterwards.");
});
