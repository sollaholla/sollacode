// @vitest-environment happy-dom

import {
  SHARED_BACKEND_AFFECTED_CHATS_INLINE_LIMIT,
  SHARED_BACKEND_AFFECTED_CHATS_PAGE_SIZE,
  type SharedBackendAffectedChats,
} from "@t3tools/client-runtime/state/shared-backend-selectors";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children?: React.ReactNode }) => <a href="#chat">{children}</a>,
}));

import { SharedBackendAffectedChatsPreview } from "./SharedBackendAffectedChats";

const TOTAL = 600;

function makeAffected(): SharedBackendAffectedChats {
  return {
    total: TOTAL,
    workingCount: 3,
    queuedCount: 0,
    idleCount: TOTAL - 3,
    chats: Array.from({ length: TOTAL }, (_, index) => ({
      threadId: ThreadId.make(`chat-${index}`),
      title: `Acme task ${index + 1}`,
      state: index < 3 ? ("working" as const) : ("idle" as const),
    })),
  };
}

describe("SharedBackendAffectedChatsPreview", () => {
  it("renders a fixed number of rows inline and pages the full list", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () =>
      root.render(
        <SharedBackendAffectedChatsPreview
          environmentId={EnvironmentId.make("env-1")}
          affected={makeAffected()}
          change={{ kind: "model", targetLabel: "Gemini 4 Neon · High" }}
          dialogTitle="Chats on the Antigravity pool"
        />,
      ),
    );

    expect(container.textContent).toContain("600 chats will switch to Gemini 4 Neon · High");
    expect(container.querySelectorAll("[data-shared-backend-affected-chat]")).toHaveLength(
      SHARED_BACKEND_AFFECTED_CHATS_INLINE_LIMIT,
    );

    const showAll = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === `Show all ${TOTAL} chats`,
    )!;
    await act(async () => showAll.click());

    const page = () => document.querySelector("[data-shared-backend-affected-page]")!;
    expect(page().querySelectorAll("[data-shared-backend-affected-chat]")).toHaveLength(
      SHARED_BACKEND_AFFECTED_CHATS_PAGE_SIZE,
    );
    expect(page().textContent).toContain("Acme task 1");

    const next = document.querySelector('button[aria-label="Next page"]') as HTMLButtonElement;
    await act(async () => next.click());
    expect(page().querySelectorAll("[data-shared-backend-affected-chat]")).toHaveLength(
      SHARED_BACKEND_AFFECTED_CHATS_PAGE_SIZE,
    );
    expect(page().textContent).toContain(
      `Acme task ${SHARED_BACKEND_AFFECTED_CHATS_PAGE_SIZE + 1}`,
    );
    expect(page().textContent).not.toContain("Acme task 1 ");
    // Never the whole list at once, inline or in the dialog.
    expect(document.querySelectorAll("[data-shared-backend-affected-chat]").length).toBeLessThan(
      SHARED_BACKEND_AFFECTED_CHATS_INLINE_LIMIT + SHARED_BACKEND_AFFECTED_CHATS_PAGE_SIZE + 1,
    );

    await act(async () => root.unmount());
    container.remove();
  });
});
