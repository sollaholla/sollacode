import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import {
  EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  ProviderInstanceId,
} from "@t3tools/contracts";

import { appAtomRegistry } from "./atom-registry";
import {
  clearComposerDraftContentState,
  composerDraftsAtom,
  decodePersistedComposerDrafts,
  type ComposerDraft,
  getComposerDraftSnapshot,
  mergeComposerDraftContentState,
  removeComposerDraftsForEnvironment,
  restoreComposerDraftSnapshotState,
} from "./use-composer-drafts";

const DRAFT: ComposerDraft = {
  text: "hello",
  attachments: [],
};

afterEach(() => {
  appAtomRegistry.set(composerDraftsAtom, {});
});

describe("mobile composer drafts", () => {
  it("hydrates selector state even when the message content is empty", () => {
    expect(
      decodePersistedComposerDrafts({
        schemaVersion: 1,
        drafts: {
          "new-task:environment-1:project-1": {
            text: "",
            attachments: [],
            modelSelection: {
              instanceId: "codex",
              model: "gpt-5.4",
              options: [{ id: "reasoningEffort", value: "xhigh" }],
            },
            runtimeMode: "approval-required",
            interactionMode: "plan",
            workspaceSelection: {
              mode: "worktree",
              branch: "main",
              worktreePath: null,
            },
          },
        },
      }),
    ).toEqual({
      "new-task:environment-1:project-1": {
        text: "",
        attachments: [],
        modelSelection: {
          instanceId: "codex",
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "xhigh" }],
        },
        runtimeMode: "approval-required",
        interactionMode: "plan",
        workspaceSelection: {
          mode: "worktree",
          branch: "main",
          worktreePath: null,
        },
      },
    });
  });

  it("keeps legacy content-only drafts and rejects invalid selector state", () => {
    expect(
      decodePersistedComposerDrafts({
        schemaVersion: 1,
        drafts: {
          "environment-1:thread-1": DRAFT,
        },
      }),
    ).toEqual({
      "environment-1:thread-1": DRAFT,
    });

    expect(() =>
      decodePersistedComposerDrafts({
        schemaVersion: 1,
        drafts: {
          "environment-1:thread-1": {
            ...DRAFT,
            runtimeMode: "sometimes-safe",
          },
        },
      }),
    ).toThrow();
  });

  it("clears sent content without clearing the selected model or workspace", () => {
    const draftKey = "environment-1:thread-1";
    const draft: ComposerDraft = {
      text: "send this",
      attachments: [],
      importedShareIds: ["share-1"],
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "xhigh" }],
      },
      workspaceSelection: {
        mode: "worktree",
        branch: "main",
        worktreePath: null,
      },
    };

    expect(clearComposerDraftContentState({ [draftKey]: draft }, draftKey)).toEqual({
      [draftKey]: {
        modelSelection: draft.modelSelection,
        workspaceSelection: draft.workspaceSelection,
        text: "",
        attachments: [],
      },
    });
  });

  it("reads the latest selector state synchronously for send", () => {
    const draftKey = "environment-1:thread-1";
    const selectedDraft: ComposerDraft = {
      text: "send this",
      attachments: [],
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "xhigh" }],
      },
    };
    appAtomRegistry.set(composerDraftsAtom, { [draftKey]: selectedDraft });

    expect(getComposerDraftSnapshot(draftKey)).toEqual(selectedDraft);
  });

  it("merges shared content into a project draft without duplicating retries", () => {
    const draftKey = "new-task:environment-1:project-1";
    const sharedAttachment = {
      id: "share-1:image:0",
      type: "image" as const,
      name: "Screenshot.png",
      mimeType: "image/png",
      sizeBytes: 3,
      dataUrl: "data:image/png;base64,YWJj",
      previewUri: "data:image/png;base64,YWJj",
    };
    const existing: Record<string, ComposerDraft> = {
      [draftKey]: { text: "Existing context", attachments: [] },
    };
    const content = {
      text: "Shared note",
      attachments: [sharedAttachment],
      sourceShareId: "share-1",
    };

    const merged = mergeComposerDraftContentState(existing, draftKey, content);
    expect(merged[draftKey]).toMatchObject({
      text: "Existing context\n\nShared note",
      attachments: [sharedAttachment],
      importedShareIds: ["share-1"],
    });
    expect(mergeComposerDraftContentState(merged, draftKey, content)).toBe(merged);

    const edited = {
      ...merged,
      [draftKey]: { ...merged[draftKey]!, text: "User edited the imported context" },
    };
    expect(mergeComposerDraftContentState(edited, draftKey, content)).toBe(edited);
  });

  it("preserves existing images when shared content exceeds the draft attachment limit", () => {
    const draftKey = "new-task:environment-1:project-1";
    const image = (id: string) => ({
      id,
      type: "image" as const,
      name: `${id}.png`,
      mimeType: "image/png",
      sizeBytes: 3,
      dataUrl: "data:image/png;base64,YWJj",
      previewUri: "data:image/png;base64,YWJj",
    });
    const existingImage = image("existing");
    // One more shared image than the cap allows alongside the existing one, so
    // exactly one must be dropped from the tail regardless of the cap's value.
    const sharedImages = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, (_, index) =>
      image(`shared-${index}`),
    );

    const merged = mergeComposerDraftContentState(
      { [draftKey]: { text: "", attachments: [existingImage] } },
      draftKey,
      { text: "", attachments: sharedImages },
    );

    expect(merged[draftKey]?.attachments).toHaveLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
    expect(merged[draftKey]?.attachments[0]).toEqual(existingImage);
    expect(merged[draftKey]?.attachments.at(-1)?.id).toBe(
      `shared-${PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 2}`,
    );
  });

  it("restores the exact draft captured before an interrupted share import", () => {
    const draftKey = "new-task:environment-1:project-1";
    const beforeImport: ComposerDraft = {
      text: "Existing context",
      attachments: [],
      runtimeMode: "approval-required",
    };
    const imported: ComposerDraft = {
      ...beforeImport,
      text: "Existing context\n\nShared note",
      importedShareIds: ["share-1"],
    };

    expect(
      restoreComposerDraftSnapshotState({ [draftKey]: imported }, draftKey, beforeImport),
    ).toEqual({ [draftKey]: beforeImport });
    expect(
      restoreComposerDraftSnapshotState({ [draftKey]: imported }, draftKey, {
        text: "",
        attachments: [],
      }),
    ).toEqual({});
  });

  it("removes only drafts owned by the selected environment", () => {
    const environmentId = EnvironmentId.make("environment-cloud");
    const retainedEnvironmentId = EnvironmentId.make("environment-local");

    expect(
      removeComposerDraftsForEnvironment(
        {
          [`${environmentId}:thread-cloud`]: DRAFT,
          [`new-task:${environmentId}:project-cloud`]: DRAFT,
          [`${retainedEnvironmentId}:thread-local`]: DRAFT,
          [`new-task:${retainedEnvironmentId}:project-local`]: DRAFT,
        },
        environmentId,
      ),
    ).toEqual({
      [`${retainedEnvironmentId}:thread-local`]: DRAFT,
      [`new-task:${retainedEnvironmentId}:project-local`]: DRAFT,
    });
  });

  it("waits for cold-start hydration before debounced writes and serializes environment clears through the persistence queue", async () => {
    vi.useFakeTimers();
    let resolveDiskRead!: (value: string) => void;
    const diskReadPromise = new Promise<string>((resolve) => {
      resolveDiskRead = resolve;
    });
    const writes: Array<string> = [];
    let resolveFirstWrite!: () => void;
    const firstWriteDone = new Promise<void>((resolve) => {
      resolveFirstWrite = resolve;
    });
    const envToClear = EnvironmentId.make("environment-clear");
    const envToKeep = EnvironmentId.make("environment-keep");

    vi.resetModules();
    vi.doMock("expo-file-system", () => ({
      Paths: { document: "/mock-doc" },
      Directory: class {
        create() {}
      },
      File: class {
        exists = true;
        create() {}
        text() {
          return diskReadPromise;
        }
        write(content: string) {
          writes.push(content);
          if (writes.length === 1) {
            resolveFirstWrite();
          }
        }
      },
    }));

    try {
      const mod = await import("./use-composer-drafts");
      const { appAtomRegistry: freshRegistry } = await import("./atom-registry");

      // Edit draft B on cold start BEFORE disk hydration finishes.
      mod.setComposerDraftText(`${envToKeep}:thread-b`, "typed before hydrate");

      // Advance past the 200ms debounce while hydration is still pending.
      await vi.advanceTimersByTimeAsync(250);
      expect(writes).toHaveLength(0);

      // Now disk hydration finishes with existing drafts A and C.
      resolveDiskRead(
        JSON.stringify({
          schemaVersion: 1,
          drafts: {
            [`${envToKeep}:thread-a`]: { text: "persisted A", attachments: [] },
            [`${envToClear}:thread-c`]: { text: "persisted C", attachments: [] },
          },
        }),
      );
      await firstWriteDone;

      // The debounced write must now persist ALL THREE merged drafts (A, B, C), never clobbering A or C.
      expect(writes.length).toBeGreaterThanOrEqual(1);
      const mergedDoc = JSON.parse(writes.at(-1)!) as { drafts: Record<string, ComposerDraft> };
      expect(Object.keys(mergedDoc.drafts).sort()).toEqual([
        `${envToClear}:thread-c`,
        `${envToKeep}:thread-a`,
        `${envToKeep}:thread-b`,
      ]);
      expect(mergedDoc.drafts[`${envToKeep}:thread-a`]?.text).toBe("persisted A");
      expect(mergedDoc.drafts[`${envToKeep}:thread-b`]?.text).toBe("typed before hydrate");

      // Clearing an environment must serialize through the queue and persist cleanly.
      await mod.clearComposerDraftsEnvironment(envToClear);
      const afterClearDoc = JSON.parse(writes.at(-1)!) as { drafts: Record<string, ComposerDraft> };
      expect(Object.keys(afterClearDoc.drafts).sort()).toEqual([
        `${envToKeep}:thread-a`,
        `${envToKeep}:thread-b`,
      ]);
      freshRegistry.set(mod.composerDraftsAtom, {});
    } finally {
      vi.doUnmock("expo-file-system");
      vi.useRealTimers();
    }
  });

  it("refuses to overwrite drafts.json after a cold-start read failure and reads live atom state during mergeComposerDraftContent", async () => {
    vi.useFakeTimers();
    let shouldFailRead = true;
    const writes: Array<string> = [];
    let resolveRecoveredWrite!: () => void;
    const recoveredWriteDone = new Promise<void>((resolve) => {
      resolveRecoveredWrite = resolve;
    });
    const envId = EnvironmentId.make("environment-recovery");

    vi.resetModules();
    vi.doMock("expo-file-system", () => ({
      Paths: { document: "/mock-doc" },
      Directory: class {
        create() {}
      },
      File: class {
        exists = true;
        create() {}
        text() {
          if (shouldFailRead) {
            return Promise.reject(new Error("EIO transient read failure"));
          }
          return Promise.resolve(
            JSON.stringify({
              schemaVersion: 1,
              drafts: {
                [`${envId}:existing`]: { text: "from disk", attachments: [] },
              },
            }),
          );
        }
        write(content: string) {
          writes.push(content);
          if (writes.length === 1) {
            resolveRecoveredWrite();
          }
        }
      },
    }));

    try {
      const mod = await import("./use-composer-drafts");
      const { appAtomRegistry: freshRegistry } = await import("./atom-registry");

      // Typing while disk read is failing must NOT clobber drafts.json.
      mod.setComposerDraftText(`${envId}:typed-during-outage`, "local edit");
      await vi.advanceTimersByTimeAsync(250);
      await Promise.resolve();
      await Promise.resolve();
      expect(writes).toHaveLength(0);

      // Once disk recovers, the next edit retries hydration, merges existing disk
      // drafts with in-memory edits, and persists both without data loss.
      shouldFailRead = false;
      mod.setComposerDraftText(`${envId}:typed-after-recovery`, "second edit");
      await vi.advanceTimersByTimeAsync(250);
      await recoveredWriteDone;

      const recoveredDoc = JSON.parse(writes.at(-1)!) as { drafts: Record<string, ComposerDraft> };
      expect(Object.keys(recoveredDoc.drafts).sort()).toEqual([
        `${envId}:existing`,
        `${envId}:typed-after-recovery`,
        `${envId}:typed-during-outage`,
      ]);
      expect(recoveredDoc.drafts[`${envId}:existing`]?.text).toBe("from disk");

      // Concurrent edit while mergeComposerDraftContent runs must stay in the persisted snapshot.
      const mergePromise = mod.mergeComposerDraftContent(`${envId}:shared`, {
        text: "shared text",
        attachments: [],
      });
      mod.setComposerDraftText(`${envId}:concurrent`, "typed concurrently");
      await mergePromise;

      const latestDoc = JSON.parse(writes.at(-1)!) as { drafts: Record<string, ComposerDraft> };
      expect(latestDoc.drafts[`${envId}:shared`]?.text).toBe("shared text");
      expect(latestDoc.drafts[`${envId}:concurrent`]?.text).toBe("typed concurrently");
      freshRegistry.set(mod.composerDraftsAtom, {});
    } finally {
      vi.doUnmock("expo-file-system");
      vi.useRealTimers();
    }
  });

  it("writes drafts atomically via temp file move and recovers cleanly from corrupted drafts.json", async () => {
    vi.useFakeTimers();
    const files = new Map<string, string>([["drafts.json", '{"schemaVersion":1,"drafts":{trun']]);
    const moved: Array<{ from: string; to: string; overwrite: boolean | undefined }> = [];
    const envId = EnvironmentId.make("environment-corrupt");

    vi.resetModules();
    vi.doMock("expo-file-system", () => ({
      Paths: { document: "/mock-doc" },
      Directory: class {
        create() {}
      },
      File: class MockFile {
        readonly name: string;
        constructor(_dir: unknown, name: string) {
          this.name = name;
        }
        get exists() {
          return files.has(this.name);
        }
        create() {
          if (!files.has(this.name)) {
            files.set(this.name, "");
          }
        }
        text() {
          return Promise.resolve(files.get(this.name) ?? "");
        }
        write(content: string) {
          files.set(this.name, content);
        }
        move(destination: { name: string }, options?: { overwrite?: boolean }) {
          moved.push({ from: this.name, to: destination.name, overwrite: options?.overwrite });
          const content = files.get(this.name) ?? "";
          files.delete(this.name);
          files.set(destination.name, content);
          return Promise.resolve();
        }
      },
    }));

    try {
      const mod = await import("./use-composer-drafts");
      const { appAtomRegistry: freshRegistry } = await import("./atom-registry");

      // Corrupt JSON must quarantine the broken file and allow Share Sheet merges & edits to succeed.
      await mod.mergeComposerDraftContent(`${envId}:recovered`, {
        text: "recovered share text",
        attachments: [],
      });

      expect(
        moved.some((entry) => entry.from === "drafts.json" && entry.to === "drafts.json.corrupt"),
      ).toBe(true);
      expect(
        moved.some(
          (entry) =>
            entry.from === "drafts.json.tmp" &&
            entry.to === "drafts.json" &&
            entry.overwrite === true,
        ),
      ).toBe(true);
      const saved = JSON.parse(files.get("drafts.json")!) as {
        drafts: Record<string, ComposerDraft>;
      };
      expect(saved.drafts[`${envId}:recovered`]?.text).toBe("recovered share text");
      freshRegistry.set(mod.composerDraftsAtom, {});
    } finally {
      vi.doUnmock("expo-file-system");
      vi.useRealTimers();
    }
  });
});
