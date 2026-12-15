// @vitest-environment happy-dom

import type { EnvironmentId, VibeItemId, VibeOwnerCriterion } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  detailAtom: { _tag: "vibe-item-detail" },
  ownerCriteria: null as null | ReadonlyArray<VibeOwnerCriterion>,
  attest: vi.fn(),
  refreshDetail: vi.fn(),
}));

vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown) =>
      atom === fixture.detailAtom
        ? fixture.ownerCriteria
          ? AsyncResult.success({ ownerCriteria: fixture.ownerCriteria })
          : AsyncResult.initial()
        : actual.useAtomValue(atom as never),
    useAtomRefresh: (atom: unknown) =>
      atom === fixture.detailAtom ? fixture.refreshDetail : actual.useAtomRefresh(atom as never),
  };
});

vi.mock("../../state/vibe", () => ({
  vibeEnvironment: {
    itemDetail: () => fixture.detailAtom,
    attestCriterion: { _tag: "attestCriterion" },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => fixture.attest,
}));

import { VibeOwnerAttestation } from "./VibeOwnerAttestation";

const environmentId = "env-1" as EnvironmentId;
const itemId = "item-1" as VibeItemId;
const otherItemId = "item-2" as VibeItemId;
const pending = (criterion: string, text: string): VibeOwnerCriterion => ({
  criterion,
  text,
  attestation: null,
});
const attested = (criterion: string, text: string): VibeOwnerCriterion => ({
  criterion,
  text,
  attestation: {
    criterion,
    textSha256: "a".repeat(64),
    commit: "0123456789abcdef0123",
    attestedBy: "Owner (Studio Mac, session 1234abcd)",
    attestedAt: "2026-12-14T10:00:00.000Z",
    note: "Ran the level on my GPU box; no holes.",
  },
});

async function render(currentItemId: VibeItemId = itemId) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<VibeOwnerAttestation environmentId={environmentId} itemId={currentItemId} />);
  });
  return {
    container,
    rerender: async (nextItemId: VibeItemId) => {
      await act(async () => {
        root.render(<VibeOwnerAttestation environmentId={environmentId} itemId={nextItemId} />);
      });
    },
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

async function type(textarea: HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      textarea,
      value,
    );
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("VibeOwnerAttestation", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    fixture.ownerCriteria = [
      pending("C2", "[owner] The level renders in the engine"),
      attested("C3", "[owner-attested] Frame pacing feels right"),
    ];
    fixture.attest.mockReset();
    fixture.refreshDetail.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows each owner criterion with a labelled note field or its attestation", async () => {
    const { container, unmount } = await render();
    const region = container.querySelector('section[aria-label="Owner attestation"]');
    expect(region?.textContent).toContain("C2[owner] The level renders in the engine");
    const textarea = container.querySelector("textarea")!;
    const label = container.querySelector(`label[for="${textarea.id}"]`);
    expect(label?.textContent).toBe("What you ran and the result");
    // Only the pending criterion takes a note.
    expect(container.querySelectorAll("textarea")).toHaveLength(1);
    const button = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(button.textContent).toBe("Attest C2");
    expect(button.disabled).toBe(true);
    expect(region?.textContent).toContain("Attested by Owner (Studio Mac, session 1234abcd)");
    expect(region?.textContent).toContain("0123456789ab");
    expect(region?.textContent).toContain("Ran the level on my GPU box; no holes.");
    expect(container.querySelector("time")?.getAttribute("dateTime")).toBe(
      "2026-12-14T10:00:00.000Z",
    );
    await unmount();
  });

  it("sends the trimmed note and shows the server's updated criteria", async () => {
    fixture.attest.mockResolvedValue({
      _tag: "Success",
      value: {
        item: {},
        ownerCriteria: [
          attested("C2", "[owner] The level renders in the engine"),
          attested("C3", "[owner-attested] Frame pacing feels right"),
        ],
      },
    });
    const { container, unmount } = await render();
    await type(container.querySelector("textarea")!, "  Ran it on my GPU box.  ");
    const button = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    expect(fixture.attest).toHaveBeenCalledWith({
      environmentId,
      input: { itemId, criterion: "C2", note: "Ran it on my GPU box." },
    });
    expect(fixture.refreshDetail).toHaveBeenCalledTimes(1);
    expect(container.querySelector("textarea")).toBeNull();
    expect(container.textContent?.match(/Attested by/gu)).toHaveLength(2);
    await unmount();
  });

  it("lets newer server updates replace optimistic state instead of shadowing them", async () => {
    fixture.ownerCriteria = [
      pending("C2", "[owner] The level renders in the engine"),
      pending("C3", "[owner-attested] Frame pacing feels right"),
    ];
    fixture.attest.mockResolvedValue({
      _tag: "Success",
      value: {
        item: {},
        ownerCriteria: [
          attested("C2", "[owner] The level renders in the engine"),
          pending("C3", "[owner-attested] Frame pacing feels right"),
        ],
      },
    });
    const { container, rerender, unmount } = await render(itemId);
    await type(container.querySelector("textarea")!, "Verified C2.");
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(),
    );
    expect(fixture.refreshDetail).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll("textarea")).toHaveLength(1);

    // Server refresh brings back C3 attested (for example via another client or chat).
    fixture.ownerCriteria = [
      attested("C2", "[owner] The level renders in the engine"),
      attested("C3", "[owner-attested] Frame pacing feels right"),
    ];
    await rerender(itemId);
    expect(container.querySelector("textarea")).toBeNull();
    expect(container.textContent?.match(/Attested by/gu)).toHaveLength(2);
    await unmount();
  });

  it("keeps the note and announces a refusal", async () => {
    fixture.attest.mockResolvedValue({
      _tag: "Failure",
      cause: Cause.fail(new Error("The checkout is no longer the reviewed revision 0123456789ab.")),
    });
    const { container, unmount } = await render();
    const textarea = container.querySelector("textarea")!;
    await type(textarea, "Ran it.");
    await act(async () => container.querySelector<HTMLButtonElement>("button")!.click());
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("no longer the reviewed revision");
    expect(textarea.value).toBe("Ran it.");
    expect(textarea.getAttribute("aria-invalid")).toBe("true");
    expect(textarea.getAttribute("aria-describedby")).toBe(alert?.id);
    expect(fixture.refreshDetail).not.toHaveBeenCalled();
    await unmount();
  });

  it("drops optimistic state and draft notes when switching to another item", async () => {
    fixture.attest.mockResolvedValue({
      _tag: "Success",
      value: {
        item: {},
        ownerCriteria: [
          attested("C2", "[owner] The level renders in the engine"),
          attested("C3", "[owner-attested] Frame pacing feels right"),
        ],
      },
    });
    const { container, rerender, unmount } = await render(itemId);
    await type(container.querySelector("textarea")!, "Verified on item 1.");
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(),
    );
    expect(container.querySelector("textarea")).toBeNull();

    fixture.ownerCriteria = [pending("C2", "[owner] Second item visual check")];
    await rerender(otherItemId);
    expect(container.textContent).toContain("Second item visual check");
    expect(container.textContent).not.toContain("The level renders in the engine");
    const textarea = container.querySelector("textarea")!;
    expect(textarea.value).toBe("");
    await unmount();
  });

  it("renders nothing for an item without owner criteria and waits while loading", async () => {
    fixture.ownerCriteria = null;
    const loading = await render();
    expect(loading.container.textContent).toBe("Loading owner criteria…");
    await loading.unmount();
    fixture.ownerCriteria = [];
    const empty = await render();
    expect(empty.container.innerHTML).toBe("");
    await empty.unmount();
  });
});
