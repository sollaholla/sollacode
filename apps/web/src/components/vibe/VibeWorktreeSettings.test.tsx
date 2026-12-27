// @vitest-environment happy-dom

import {
  EnvironmentAuthorizationError,
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  VIBE_MAX_WORKTREE_RESERVE_BYTES,
  VibeInvalidRequestError,
  type VibeBoard,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const updateBoard = vi.hoisted(() => vi.fn());
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => updateBoard }));

import {
  describeVibeStart,
  formatVibeSpaceWait,
  parseReserveGb,
  VibeWorktreeSettings,
  VibeWorktreeSizePill,
  withVibeFinishedWorktrees,
} from "./VibeWorktreeSettings";
import { StorageSummary, WorktreeRow, storageRows } from "./WorktreeStorage";

const ENV_ID = EnvironmentId.make("env-1");
const PROJECT_ID = ProjectId.make("project-1");
const GB = 1024 ** 3;

type Board = Pick<
  VibeBoard,
  "worktreesDir" | "worktreeReserveBytes" | "useBackupWorktrees" | "updatedAt"
>;
const makeBoard = (overrides: Partial<Board> = {}): Board => ({
  worktreesDir: null,
  worktreeReserveBytes: null,
  updatedAt: "2026-12-20T10:00:00.000Z",
  ...overrides,
});

async function renderSettings(board: Board) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (next: Board) =>
    act(async () =>
      root.render(
        <VibeWorktreeSettings board={next} environmentId={ENV_ID} projectId={PROJECT_ID} />,
      ),
    );
  await render(board);
  const field = (label: string) => {
    const id = Array.from(container.querySelectorAll("label")).find(
      (entry) => entry.textContent === label,
    )?.htmlFor;
    return document.getElementById(id ?? "") as HTMLInputElement;
  };
  const button = (text: string) =>
    Array.from(container.querySelectorAll("button")).find((entry) => entry.textContent === text)!;
  return {
    container,
    render,
    folder: () => field("Folder for new worktrees"),
    reserve: () => field("Keep free (GB)"),
    button,
    type: (input: HTMLInputElement, value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }),
    submit: () =>
      act(async () => {
        container
          .querySelector("form")!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      }),
    cleanup: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe("VibeWorktreeSettings", () => {
  afterEach(() => updateBoard.mockReset());

  it("saves only what changed, keeps it until the board catches up, and clears it again", async () => {
    const board = makeBoard();
    const view = await renderSettings(board);
    try {
      expect(view.folder().placeholder).toBe("Default folder");
      expect(view.button("Save").disabled).toBe(true);

      const saved = makeBoard({
        worktreesDir: "D:\\Studio\\worktrees",
        updatedAt: "2026-12-20T10:01:00.000Z",
      });
      updateBoard.mockResolvedValueOnce(AsyncResult.success({ board: saved }));
      await view.type(view.folder(), " D:\\Studio\\worktrees ");
      await view.submit();
      expect(updateBoard).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, worktreesDir: "D:\\Studio\\worktrees" },
      });
      expect(view.folder().value).toBe("D:\\Studio\\worktrees");
      expect(view.button("Save").disabled).toBe(true);

      await view.render(saved);
      updateBoard.mockResolvedValueOnce(
        AsyncResult.success({
          board: makeBoard({
            worktreeReserveBytes: 20 * GB,
            updatedAt: "2026-12-20T10:02:00.000Z",
          }),
        }),
      );
      await view.type(view.folder(), "");
      await view.type(view.reserve(), "20");
      await view.submit();
      expect(updateBoard).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, worktreesDir: null, worktreeReserveBytes: 20 * GB },
      });
      expect(view.folder().value).toBe("");
      expect(view.reserve().value).toBe("20");
    } finally {
      await view.cleanup();
    }
  });

  it("shows why a folder was refused and keeps the draft", async () => {
    const view = await renderSettings(makeBoard());
    try {
      updateBoard.mockResolvedValueOnce(
        AsyncResult.failure(
          Cause.fail(new VibeInvalidRequestError({ detail: "The drive is not mounted." })),
        ),
      );
      await view.type(view.folder(), "/Volumes/Studio/worktrees");
      await view.submit();
      expect(view.container.querySelector('[role="alert"]')?.textContent).toBe(
        "The drive is not mounted.",
      );
      expect(view.folder().value).toBe("/Volumes/Studio/worktrees");

      updateBoard.mockResolvedValueOnce(
        AsyncResult.failure(
          Cause.fail(
            new EnvironmentAuthorizationError({
              message: "missing required scope",
              requiredScope: "terminal:operate",
            }),
          ),
        ),
      );
      await view.submit();
      expect(view.container.querySelector('[role="alert"]')?.textContent).toBe(
        "This device isn't allowed to change worktree storage. It needs terminal access.",
      );

      await act(async () => view.button("Cancel").click());
      expect(view.folder().value).toBe("");
      expect(view.container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      await view.cleanup();
    }
  });

  it("lets a board stay off the backup drive, unless it has its own folder", async () => {
    const view = await renderSettings(makeBoard({ useBackupWorktrees: true }));
    const choice = () => view.container.querySelector<HTMLElement>('[role="checkbox"]');
    try {
      expect(choice()?.getAttribute("aria-checked")).toBe("true");
      expect(choice()?.closest("label")?.textContent).toContain("Use the backup drive");
      const saved = makeBoard({
        useBackupWorktrees: false,
        updatedAt: "2026-12-20T10:01:00.000Z",
      });
      updateBoard.mockResolvedValueOnce(AsyncResult.success({ board: saved }));
      await act(async () =>
        view.container.querySelector<HTMLElement>('input[type="checkbox"]')!.click(),
      );
      await view.submit();
      expect(updateBoard).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, useBackupWorktrees: false },
      });
      expect(choice()?.getAttribute("aria-checked")).toBe("false");

      await view.type(view.folder(), "/work/trees");
      expect(choice()?.hasAttribute("data-disabled")).toBe(true);
      expect(view.container.textContent).toContain("never uses the backup drive");

      // An older server doesn't know the setting.
      await view.render(makeBoard({ updatedAt: "2026-12-20T10:02:00.000Z" }));
      expect(choice()).toBeNull();
    } finally {
      await view.cleanup();
    }
  });

  it("refuses an unusable reserve without asking the server", async () => {
    const view = await renderSettings(makeBoard());
    try {
      await view.type(view.reserve(), "lots");
      await view.submit();
      expect(updateBoard).not.toHaveBeenCalled();
      expect(view.container.querySelector('[role="alert"]')?.textContent).toContain("number of GB");
    } finally {
      await view.cleanup();
    }
  });
});

describe("parseReserveGb", () => {
  it("reads amounts, treats empty and zero as no extra reserve, and refuses the rest", () => {
    expect(parseReserveGb(" 14 ")).toBe(14 * GB);
    expect(parseReserveGb("1,5")).toBe(1.5 * GB);
    expect(parseReserveGb("")).toBeNull();
    expect(parseReserveGb("0")).toBeNull();
    expect(parseReserveGb("-3")).toBeUndefined();
    expect(parseReserveGb("1e3")).toBeUndefined();
    expect(parseReserveGb(String(VIBE_MAX_WORKTREE_RESERVE_BYTES / GB + 1))).toBeUndefined();
  });
});

describe("formatVibeSpaceWait", () => {
  it("gives the numbers when they are known and the reason when they are not", () => {
    const bytes = (gb: number) => NonNegativeInt.make(gb * GB);
    expect(
      formatVibeSpaceWait({ message: "Long text", neededBytes: bytes(14), freeBytes: bytes(9) }),
    ).toBe("Waiting for disk space: needs 14.0 GB, 9.00 GB free");
    expect(
      formatVibeSpaceWait({ message: "Long text", neededBytes: bytes(14), freeBytes: null }),
    ).toBe("Waiting for disk space: needs 14.0 GB, free space unknown");
    expect(
      formatVibeSpaceWait({
        message: "Long text",
        neededBytes: bytes(28),
        freeBytes: bytes(40),
        promisedBytes: bytes(23),
      }),
    ).toBe(
      "Waiting for disk space: needs 28.0 GB, 40.0 GB free, 23.0 GB of it for another checkout",
    );
    expect(
      formatVibeSpaceWait({
        message: "The worktree folder is missing.",
        neededBytes: null,
        freeBytes: null,
      }),
    ).toBe("The worktree folder is missing.");
  });

  it("adds what finished tickets still use", () => {
    const bytes = (gb: number) => NonNegativeInt.make(gb * GB);
    const wait = {
      message: "It starts by itself when there is room.",
      neededBytes: bytes(14),
      freeBytes: bytes(9),
      finishedWorktrees: {
        count: NonNegativeInt.make(3),
        bytes: bytes(52),
        unmeasured: NonNegativeInt.make(0),
      },
    };
    expect(formatVibeSpaceWait(wait)).toBe(
      "Waiting for disk space: needs 14.0 GB, 9.00 GB free. 3 finished tickets still have worktrees here. Removing them frees up to 52 GB.",
    );
    expect(
      formatVibeSpaceWait({
        ...wait,
        neededBytes: bytes(28),
        freeBytes: bytes(40),
        promisedBytes: bytes(23),
      }),
    ).toBe(
      "Waiting for disk space: needs 28.0 GB, 40.0 GB free, 23.0 GB of it for another checkout. 3 finished tickets still have worktrees here. Removing them frees up to 52 GB.",
    );
    expect(withVibeFinishedWorktrees(wait.message, wait)).toBe(
      "It starts by itself when there is room. 3 finished tickets still have worktrees here. Removing them frees up to 52 GB.",
    );
    expect(
      withVibeFinishedWorktrees(wait.message, {
        ...wait,
        finishedWorktrees: {
          ...wait.finishedWorktrees,
          privateBytes: bytes(11),
        },
      }),
    ).toBe(
      "It starts by itself when there is room. 3 finished tickets still have worktrees here. Removing them frees at least 11 GB.",
    );
  });
});

describe("VibeWorktreeSizePill and StorageSummary", () => {
  it("renders honest freed-space pills with screen-reader details and tooltip", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <div>
            <VibeWorktreeSizePill
              item={{
                worktreeBytes: NonNegativeInt.make(75 * GB),
                worktreePrivateBytes: NonNegativeInt.make(11 * GB),
              }}
            />
            <VibeWorktreeSizePill item={{ worktreeBytes: NonNegativeInt.make(75 * GB) }} />
            <VibeWorktreeSizePill
              item={{
                worktreeBytes: NonNegativeInt.make(10 * GB),
                worktreePrivateBytes: NonNegativeInt.make(0),
              }}
            />
          </div>,
        ),
      );
      const pills = Array.from(container.querySelectorAll('[data-slot="vibe-worktree-size"]'));
      expect(pills).toHaveLength(3);
      expect(pills[0]!.getAttribute("title")).toBe(
        "Removing this item's worktree frees at least 11 GB. The folder is 75 GB, but most of it is shared with other copies.",
      );
      expect(pills[0]!.textContent).toBe(
        "Removing the worktree frees at least 11 GB. The folder is 75 GB, but most of it is shared with other copies.",
      );
      expect(pills[1]!.getAttribute("title")).toBe(
        "Removing this item's worktree frees up to 75 GB. Files shared with other copies stay in use, so it can be less.",
      );
      expect(pills[2]!.getAttribute("title")).toContain("may free very little");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("labels folder sizes separately from removable space and explains shared rows", async () => {
    const rows = storageRows(
      [
        {
          worktreePath: "/Users/me/worktrees/acme/vibe-shared",
          title: "Shared worktree",
          bytes: NonNegativeInt.make(75 * GB),
          privateBytes: NonNegativeInt.make(11 * GB),
          state: "clean",
        },
        {
          worktreePath: "/Users/me/worktrees/acme/vibe-unknown",
          title: "Unknown private",
          bytes: NonNegativeInt.make(20 * GB),
          state: "protected",
        },
      ],
      [],
      new Set(),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <div>
            <StorageSummary rows={rows} freeBytes={40 * GB} truncated={false} />
            {rows.map((row) => (
              <WorktreeRow
                key={row.worktreePath}
                row={row}
                busy={false}
                canDiscard={false}
                onRemove={undefined}
                onCopy={() => {}}
                onCollapse={() => {}}
              />
            ))}
          </div>,
        ),
      );
      expect(container.textContent).toContain("Folder sizes");
      expect(container.textContent).toContain("95.0 GB");
      expect(container.textContent).toContain("Removable");
      expect(container.textContent).toContain("at least 11 GB");
      expect(container.textContent).toContain("By folder size:");

      const details = Array.from(container.querySelectorAll("details"));
      // Unknown private (20 GB) sorts above known private (11 GB) by the figure shown.
      expect(details[0]!.querySelector("summary")!.textContent).toContain("up to 20 GB");
      expect(details[1]!.querySelector("summary")!.textContent).toContain("at least 11 GB");
      expect(details[1]!.querySelector("summary")!.textContent).toContain("75 GB folder");
      expect(details[1]!.textContent).toContain(
        "Removing it frees at least 11 GB. The folder is 75 GB, but most of it is shared with other copies.",
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

describe("describeVibeStart", () => {
  it("only says work moved on when the item already has its worktree", () => {
    expect(describeVibeStart({ worktreePath: null })).toBe(
      "Work begins as soon as its workspace is ready.",
    );
    expect(describeVibeStart({ worktreePath: "/work/demo/item" })).toBe(
      "Moved from Queue into In progress.",
    );
    expect(describeVibeStart({ worktreePath: null }, { title: "Other" })).toBe(
      'Paused "Other" and returned it to the front of the queue.',
    );
    expect(describeVibeStart({ worktreePath: "/work/demo/item" }, undefined, 1)).toBe(
      "The board now runs up to 2 agents. Moved from Queue into In progress.",
    );
  });
});
