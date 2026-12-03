import { afterEach, expect, it } from "vite-plus/test";

import {
  usePromptStashStore,
  writePromptStashStorageForTest,
  type PromptStashEntry,
} from "./promptStashStore";

const savedEntry = {
  id: "first",
  createdAt: "2026-07-24T12:00:00.000Z",
  prompt: "Saved draft",
  attachments: [
    {
      id: "attachment",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 4,
      dataUrl: "data:image/png;base64,dGVzdA==",
    },
  ],
  droppedImageNames: [],
} satisfies PromptStashEntry;

function seed(entries: ReadonlyArray<PromptStashEntry>) {
  writePromptStashStorageForTest(JSON.stringify({ version: 2, state: { entries } }));
}

afterEach(() => writePromptStashStorageForTest(""));

it("recovers saved prompts and attachments once, preserving the order of other entries", () => {
  const newer = { ...savedEntry, id: "newer" };
  const older = { ...savedEntry, id: "older" };
  seed([newer, savedEntry, older]);

  const { takeEntry } = usePromptStashStore.getState();
  expect(takeEntry("first").entry).toEqual(savedEntry);
  expect(takeEntry("first").entry).toBeNull();
  expect(usePromptStashStore.getState().entries).toEqual([newer, older]);
});

it("keeps the prompt recoverable when the old client did not finish saving its images", () => {
  seed([{ ...savedEntry, pendingImageCount: 2 }]);
  expect(usePromptStashStore.getState().takeEntry("first").entry).toEqual({
    ...savedEntry,
    pendingImageCount: 0,
    unreadableImageNames: [
      "image 1 (not saved before reload)",
      "image 2 (not saved before reload)",
    ],
  });
});

it("treats missing or unreadable saved data as empty", () => {
  writePromptStashStorageForTest("{");
  expect(usePromptStashStore.getState().entries).toEqual([]);
});
