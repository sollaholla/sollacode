import {
  EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  appendComposerDraftAttachmentsState,
  appendComposerDraftParagraphText,
  appendComposerDraftTextState,
  clearComposerDraftContentState,
  clearComposerDraftState,
  composerImageDedupKey,
  countSkippedComposerDraftAttachments,
  createPersistedComposerDraftsDocument,
  decodePersistedComposerDrafts,
  EMPTY_COMPOSER_DRAFT,
  hasThreadModelSelectionChanged,
  hydrateComposerDraftsState,
  isComposerDraftEmpty,
  mergeComposerDraftContentState,
  mergeComposerDraftText,
  normalizeComposerDraft,
  normalizeEditedUserMessageText,
  removeComposerDraftAttachmentState,
  removeComposerDraftsForEnvironment,
  replaceComposerDraftAttachmentsState,
  resolvePlanImplementationInteractionMode,
  restoreComposerDraftSnapshotState,
  setComposerDraftTextState,
  updateComposerDraftSettingsState,
  type ComposerDraft,
  type ComposerDraftImageAttachment,
} from "./composerDrafts.ts";

function makeImage(id: string): ComposerDraftImageAttachment {
  return {
    id,
    type: "image",
    name: `${id}.png`,
    mimeType: "image/png",
    sizeBytes: 3,
    dataUrl: "data:image/png;base64,YWJj",
    previewUri: "data:image/png;base64,YWJj",
  };
}

describe("composerDrafts pure helpers", () => {
  it("normalizes missing drafts and detects emptiness across content and settings", () => {
    expect(normalizeComposerDraft(undefined)).toBe(EMPTY_COMPOSER_DRAFT);
    expect(isComposerDraftEmpty(EMPTY_COMPOSER_DRAFT)).toBe(true);
    expect(isComposerDraftEmpty({ text: "hi", attachments: [] })).toBe(false);
    expect(
      isComposerDraftEmpty({
        text: "",
        attachments: [],
        runtimeMode: "approval-required",
      }),
    ).toBe(false);
  });

  it("decodes persisted documents while dropping empty drafts and rejecting invalid modes", () => {
    expect(
      decodePersistedComposerDrafts({
        schemaVersion: 1,
        drafts: {
          "env-1:empty": { text: "", attachments: [] },
          "env-1:thread-1": {
            text: "",
            attachments: [],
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
      "env-1:thread-1": {
        text: "",
        attachments: [],
        runtimeMode: "approval-required",
        interactionMode: "plan",
        workspaceSelection: {
          mode: "worktree",
          branch: "main",
          worktreePath: null,
        },
      },
    });

    expect(() =>
      decodePersistedComposerDrafts({
        schemaVersion: 1,
        drafts: {
          "env-1:thread-1": {
            text: "hello",
            attachments: [],
            runtimeMode: "invalid-mode",
          },
        },
      }),
    ).toThrow();

    expect(
      createPersistedComposerDraftsDocument({
        "env-1:empty": { text: "", attachments: [] },
        "env-1:non-empty": { text: "keep", attachments: [] },
      }),
    ).toEqual({
      schemaVersion: 1,
      drafts: {
        "env-1:non-empty": { text: "keep", attachments: [] },
      },
    });
  });

  it("hydrates persisted drafts beneath fresher in-memory edits", () => {
    const current: Record<string, ComposerDraft> = {
      "env-1:t1": { text: "fresh", attachments: [] },
    };
    expect(hydrateComposerDraftsState({}, current)).toBe(current);
    expect(
      hydrateComposerDraftsState(
        {
          "env-1:t1": { text: "stale", attachments: [] },
          "env-1:t2": { text: "persisted", attachments: [] },
        },
        current,
      ),
    ).toEqual({
      "env-1:t1": { text: "fresh", attachments: [] },
      "env-1:t2": { text: "persisted", attachments: [] },
    });
  });

  it("reduces text, attachments, settings, clear, and restore transitions cleanly", () => {
    const key = "env-1:thread-1";
    const imageA = makeImage("a");
    const imageB = makeImage("b");

    let state: Record<string, ComposerDraft> = {};
    state = setComposerDraftTextState(state, key, "hello");
    expect(state[key]?.text).toBe("hello");

    state = appendComposerDraftTextState(state, key, " world");
    expect(state[key]?.text).toBe("hello world");

    state = appendComposerDraftAttachmentsState(state, key, [imageA]);
    expect(state[key]?.attachments).toEqual([imageA]);
    expect(appendComposerDraftAttachmentsState(state, key, [])).toBe(state);

    state = replaceComposerDraftAttachmentsState(state, key, [imageA, imageB]);
    expect(state[key]?.attachments).toEqual([imageA, imageB]);

    state = removeComposerDraftAttachmentState(state, key, "a");
    expect(state[key]?.attachments).toEqual([imageB]);

    state = updateComposerDraftSettingsState(state, key, { interactionMode: "plan" });
    expect(state[key]?.interactionMode).toBe("plan");

    const clearedContent = clearComposerDraftContentState(state, key);
    expect(clearedContent[key]).toEqual({
      text: "",
      attachments: [],
      interactionMode: "plan",
    });

    const clearedAll = clearComposerDraftState(clearedContent, key);
    expect(clearedAll).toEqual({});
    expect(clearComposerDraftState(clearedAll, key)).toBe(clearedAll);

    const restored = restoreComposerDraftSnapshotState(clearedAll, key, state[key]!);
    expect(restored[key]).toEqual(state[key]);
    expect(restoreComposerDraftSnapshotState(restored, key, EMPTY_COMPOSER_DRAFT)).toEqual({});
  });

  it("merges shared text and attachments idempotently while enforcing the attachment cap", () => {
    expect(mergeComposerDraftText("", "note")).toBe("note");
    expect(mergeComposerDraftText("existing", "")).toBe("existing");
    expect(mergeComposerDraftText("existing", "note")).toBe("existing\n\nnote");
    expect(mergeComposerDraftText("existing\n\nnote", "note")).toBe("existing\n\nnote");
    expect(appendComposerDraftParagraphText("existing", "comment")).toBe("existing\n\ncomment");
    expect(appendComposerDraftParagraphText("existing\n", "comment")).toBe("existing\ncomment");

    const key = "new-task:env-1:project-1";
    const existingImage = makeImage("existing");
    const incoming = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, (_, index) =>
      makeImage(`shared-${index}`),
    );
    const before: Record<string, ComposerDraft> = {
      [key]: { text: "Draft", attachments: [existingImage] },
    };
    const after = mergeComposerDraftContentState(before, key, {
      text: "Shared note",
      attachments: incoming,
      sourceShareId: "share-1",
    });
    expect(after[key]?.text).toBe("Draft\n\nShared note");
    expect(after[key]?.attachments).toHaveLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
    expect(after[key]?.importedShareIds).toEqual(["share-1"]);
    expect(countSkippedComposerDraftAttachments(before[key], after[key], incoming)).toBe(1);
    expect(
      mergeComposerDraftContentState(after, key, {
        text: "Shared note",
        attachments: incoming,
        sourceShareId: "share-1",
      }),
    ).toBe(after);
  });

  it("removes only drafts scoped to the target environment", () => {
    const cloudEnv = EnvironmentId.make("env-cloud");
    const localEnv = EnvironmentId.make("env-local");
    const draft: ComposerDraft = { text: "hello", attachments: [] };
    expect(
      removeComposerDraftsForEnvironment(
        {
          [`${cloudEnv}:thread-1`]: draft,
          [`new-task:${cloudEnv}:project-1`]: draft,
          [`${localEnv}:thread-2`]: draft,
          [`new-task:${localEnv}:project-2`]: draft,
        },
        cloudEnv,
      ),
    ).toEqual({
      [`${localEnv}:thread-2`]: draft,
      [`new-task:${localEnv}:project-2`]: draft,
    });
  });

  it("provides cross-client model change, edit normalization, image dedup, and plan mode helpers", () => {
    expect(composerImageDedupKey({ mimeType: "image/png", sizeBytes: 123, name: "shot.png" })).toBe(
      "image/png\u0000123\u0000shot.png",
    );

    const codex = ProviderInstanceId.make("codex");
    const claude = ProviderInstanceId.make("claudeAgent");
    expect(
      hasThreadModelSelectionChanged({
        threadModelSelection: { instanceId: codex, model: "gpt-5.4" },
        sessionProviderInstanceId: codex,
        nextModelSelection: { instanceId: codex, model: "gpt-5.4" },
      }),
    ).toBe(false);
    expect(
      hasThreadModelSelectionChanged({
        threadModelSelection: { instanceId: codex, model: "gpt-5.4" },
        sessionProviderInstanceId: claude,
        nextModelSelection: { instanceId: codex, model: "gpt-5.4" },
      }),
    ).toBe(true);
    expect(
      hasThreadModelSelectionChanged({
        threadModelSelection: { instanceId: codex, model: "gpt-5.4" },
        nextModelSelection: { instanceId: codex, model: "gpt-5.4-mini" },
      }),
    ).toBe(true);

    expect(normalizeEditedUserMessageText({ originalText: "  hi ", editedText: "hi" })).toBeNull();
    expect(normalizeEditedUserMessageText({ originalText: "hi", editedText: "   " })).toBeNull();
    expect(normalizeEditedUserMessageText({ originalText: "hi", editedText: "  updated  " })).toBe(
      "updated",
    );

    expect(resolvePlanImplementationInteractionMode("agent")).toBe("agent");
    expect(resolvePlanImplementationInteractionMode("plan")).toBe("default");
    expect(resolvePlanImplementationInteractionMode("default")).toBe("default");
    expect(resolvePlanImplementationInteractionMode(null)).toBe("default");
  });
});
