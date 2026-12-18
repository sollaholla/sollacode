// @vitest-environment happy-dom
import { ProviderInstanceId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { ThreadPausedCard } from "./ThreadPausedCard";
import type { ThreadPauseDraftView } from "./threadPauseChoices";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const claude = {
  instanceId: ProviderInstanceId.make("claude_2"),
  label: "Claude 2",
  driver: "claudeAgent",
  percentLeft: 0,
  paused: true,
};
const codex = {
  instanceId: ProviderInstanceId.make("codex"),
  label: "Codex",
  driver: "codex",
  percentLeft: 64,
  paused: false,
};

function draft(changed: boolean): ThreadPauseDraftView {
  return {
    providers: [claude, codex],
    provider: changed ? codex : claude,
    models: [{ model: "claude-opus-5-5", name: "Opus 5.5", percentLeft: 0, spent: true }],
    model: { model: "claude-opus-5-5", name: "Opus 5.5", percentLeft: 0, spent: true },
    efforts: [
      { id: "high", label: "High" },
      { id: "max", label: "Max" },
    ],
    effort: { id: "high", label: "High" },
    changed: { provider: changed, model: changed, effort: false, any: changed },
  };
}

function renderCard(changed: boolean, handlers: Record<string, () => void>) {
  return act(async () =>
    root.render(
      <ThreadPausedCard
        title="Claude 2 is out of usage"
        note={null}
        detail="Usage limit reached."
        resuming={false}
        disabled={false}
        draft={draft(changed)}
        onStageProvider={handlers.stageProvider!}
        onStageModel={handlers.stageModel!}
        onStageEffort={handlers.stageEffort!}
        onUndoStaged={handlers.undo!}
        onSignInAnother={handlers.signIn!}
        onResume={handlers.resume!}
        onDismiss={() => undefined}
        onResetSession={() => undefined}
        fixingWithAi={false}
      />,
    ),
  );
}

const buttonNamed = (pattern: RegExp) =>
  [...document.querySelectorAll("button")].find((element) =>
    pattern.test(element.textContent?.trim() ?? ""),
  );

it("stages a provider from the menu without resuming", async () => {
  const handlers = {
    stageProvider: vi.fn(),
    stageModel: vi.fn(),
    stageEffort: vi.fn(),
    undo: vi.fn(),
    signIn: vi.fn(),
    resume: vi.fn(),
  };
  await renderCard(false, handlers);
  expect(buttonNamed(/^Resume$/u)).toBeDefined();
  expect(buttonNamed(/Undo/u)).toBeUndefined();

  await act(async () => buttonNamed(/^Provider/u)!.click());
  const codexItem = [...document.querySelectorAll('[role="menuitem"]')].find((item) =>
    item.textContent?.includes("Codex"),
  ) as HTMLElement | undefined;
  expect(codexItem?.textContent).toContain("64% left");
  expect(
    [...document.querySelectorAll('[role="menuitem"]')].some((item) =>
      item.textContent?.includes("Sign in to another account"),
    ),
  ).toBe(true);
  await act(async () => codexItem!.click());

  expect(handlers.stageProvider).toHaveBeenCalledWith("codex");
  expect(handlers.resume).not.toHaveBeenCalled();
});

it("says what Resume will do once something is staged, and offers Undo", async () => {
  const handlers = {
    stageProvider: vi.fn(),
    stageModel: vi.fn(),
    stageEffort: vi.fn(),
    undo: vi.fn(),
    signIn: vi.fn(),
    resume: vi.fn(),
  };
  await renderCard(true, handlers);
  expect(buttonNamed(/^Provider/u)?.textContent).toContain("changed");
  await act(async () => buttonNamed(/Undo/u)!.click());
  expect(handlers.undo).toHaveBeenCalledOnce();
  await act(async () => buttonNamed(/Switch & resume/u)!.click());
  expect(handlers.resume).toHaveBeenCalledOnce();
});
