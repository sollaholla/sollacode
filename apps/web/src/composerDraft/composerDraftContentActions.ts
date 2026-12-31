import { defaultInstanceIdForDriver } from "@t3tools/shared/providerDriver";
import {
  DEFAULT_MODEL,
  DEFAULT_MODEL_BY_PROVIDER,
  type ModelSelection,
  type PreviewAnnotationPayload,
  ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { createModelSelection, normalizeModelSlug } from "@t3tools/shared/model";
import { ensureInlineTerminalContextPlaceholders } from "../lib/terminalContext";
import {
  type ElementContextDraft,
  elementContextDedupKey,
  newElementContextId,
} from "../lib/elementContext";
import {
  type ComposerDraftStoreGet,
  type ComposerDraftStoreSet,
  type ComposerDraftStoreState,
  type ComposerImageAttachment,
  type ComposerThreadDraftState,
  DraftId,
  composerImageDedupKey,
  createEmptyThreadDraft,
  isInteractionMode,
  isReviewCommentContext,
  isRuntimeMode,
  normalizeTerminalContextForThread,
  normalizeTerminalContextsForThread,
  resolveComposerDraftKey,
  resolveComposerThreadId,
  revokeObjectPreviewUrl,
  shouldRemoveDraft,
  terminalContextDedupKey,
} from "./composerDraftTypes";
import {
  normalizeModelSelection,
  normalizeProviderDriverKind,
} from "./composerDraftModelSelection";
import { composerDebouncedStorage } from "./composerDraftPersistence";

export type ComposerDraftContentActions = Pick<
  ComposerDraftStoreState,
  | "setStickyModelSelection"
  | "applyStickyState"
  | "setPrompt"
  | "setTerminalContexts"
  | "setModelSelection"
  | "setModelOptions"
  | "setProviderModelOptions"
  | "setRuntimeMode"
  | "setInteractionMode"
  | "addImage"
  | "addImages"
  | "removeImage"
  | "insertTerminalContext"
  | "addTerminalContext"
  | "addTerminalContexts"
  | "removeTerminalContext"
  | "clearTerminalContexts"
  | "addElementContext"
  | "setElementContexts"
  | "removeElementContext"
  | "clearElementContexts"
  | "addPreviewAnnotation"
  | "setPreviewAnnotations"
  | "removePreviewAnnotation"
  | "addReviewComment"
  | "setReviewComments"
  | "removeReviewComment"
  | "clearPersistedAttachments"
  | "syncPersistedAttachments"
  | "clearComposerContent"
  | "clearComposerPromptAndImages"
>;

function retainAttachments(draft: ComposerThreadDraftState, keep: (id: string) => boolean) {
  return {
    images: draft.images.filter((image) => keep(image.id)),
    pendingAttachments: draft.pendingAttachments?.filter((file) => keep(file.id)) ?? null,
    persistedAttachments: draft.persistedAttachments.filter((file) => keep(file.id)),
    nonPersistedImageIds: draft.nonPersistedImageIds.filter(keep),
  };
}

export function createComposerDraftContentActions(
  set: ComposerDraftStoreSet,
  get: ComposerDraftStoreGet,
): ComposerDraftContentActions {
  return {
    setStickyModelSelection: (modelSelection) => {
      const normalized = normalizeModelSelection(modelSelection);
      set((state) => {
        if (!normalized) {
          return state;
        }
        const nextMap: Partial<Record<ProviderInstanceId, ModelSelection>> = {
          ...state.stickyModelSelectionByProvider,
          [normalized.instanceId]: normalized,
        };
        if (Equal.equals(state.stickyModelSelectionByProvider, nextMap)) {
          return state.stickyActiveProvider === normalized.instanceId
            ? state
            : { stickyActiveProvider: normalized.instanceId };
        }
        return {
          stickyModelSelectionByProvider: nextMap,
          stickyActiveProvider: normalized.instanceId,
        };
      });
    },
    applyStickyState: (threadRef) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
      if (threadKey.length === 0) {
        return;
      }
      set((state) => {
        const stickyMap = state.stickyModelSelectionByProvider;
        const stickyActiveProvider = state.stickyActiveProvider;
        if (Object.keys(stickyMap).length === 0 && stickyActiveProvider === null) {
          return state;
        }
        const existing = state.draftsByThreadKey[threadKey];
        const base = existing ?? createEmptyThreadDraft();
        const nextMap = { ...base.modelSelectionByProvider };
        for (const [provider, selection] of Object.entries(stickyMap)) {
          if (selection) {
            // Iteration key comes from the instance-keyed sticky map,
            // so coerce the string back to `ProviderInstanceId` for
            // the typed lookup.
            const instanceKey = provider as ProviderInstanceId;
            const current = nextMap[instanceKey];
            nextMap[instanceKey] = {
              ...selection,
              model: current?.model ?? selection.model,
            };
          }
        }
        if (
          Equal.equals(base.modelSelectionByProvider, nextMap) &&
          base.activeProvider === stickyActiveProvider
        ) {
          return state;
        }
        const nextDraft: ComposerThreadDraftState = {
          ...base,
          modelSelectionByProvider: nextMap,
          activeProvider: stickyActiveProvider,
        };
        const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
        if (shouldRemoveDraft(nextDraft)) {
          delete nextDraftsByThreadKey[threadKey];
        } else {
          nextDraftsByThreadKey[threadKey] = nextDraft;
        }
        return { draftsByThreadKey: nextDraftsByThreadKey };
      });
    },
    setPrompt: (threadRef, prompt) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
      if (threadKey.length === 0) {
        return;
      }
      set((state) => {
        const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
        const nextDraft: ComposerThreadDraftState = {
          ...existing,
          prompt,
        };
        const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
        if (shouldRemoveDraft(nextDraft)) {
          delete nextDraftsByThreadKey[threadKey];
        } else {
          nextDraftsByThreadKey[threadKey] = nextDraft;
        }
        return { draftsByThreadKey: nextDraftsByThreadKey };
      });
    },
    setTerminalContexts: (threadRef, contexts) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef);
      const threadId = resolveComposerThreadId(get(), threadRef);
      if (!threadKey || !threadId) {
        return;
      }
      const normalizedContexts = normalizeTerminalContextsForThread(threadId, contexts);
      set((state) => {
        const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
        const nextDraft: ComposerThreadDraftState = {
          ...existing,
          prompt: ensureInlineTerminalContextPlaceholders(
            existing.prompt,
            normalizedContexts.length,
          ),
          terminalContexts: normalizedContexts,
        };
        const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
        if (shouldRemoveDraft(nextDraft)) {
          delete nextDraftsByThreadKey[threadKey];
        } else {
          nextDraftsByThreadKey[threadKey] = nextDraft;
        }
        return { draftsByThreadKey: nextDraftsByThreadKey };
      });
    },
    setModelSelection: (threadRef, modelSelection, opts) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
      if (threadKey.length === 0) {
        return;
      }
      const normalized = normalizeModelSelection(modelSelection);
      set((state) => {
        const existing = state.draftsByThreadKey[threadKey];
        if (!existing && normalized === null) {
          return state;
        }
        const base = existing ?? createEmptyThreadDraft();
        const nextMap = { ...base.modelSelectionByProvider };
        if (normalized) {
          const current = nextMap[normalized.instanceId];
          if (normalized.options !== undefined || opts?.replaceOptions) {
            // Explicit options provided (or the caller passed a complete
            // snapshot whose absent options mean "no options") → use the
            // selection as-is.
            nextMap[normalized.instanceId] = normalized as ModelSelection;
          } else {
            // No options in selection → preserve existing options, update provider+model
            nextMap[normalized.instanceId] = createModelSelection(
              normalized.instanceId,
              normalized.model,
              current?.options,
            );
          }
        }
        const nextActiveProvider = normalized?.instanceId ?? base.activeProvider;
        if (
          Equal.equals(base.modelSelectionByProvider, nextMap) &&
          base.activeProvider === nextActiveProvider
        ) {
          return state;
        }
        const nextDraft: ComposerThreadDraftState = {
          ...base,
          modelSelectionByProvider: nextMap,
          activeProvider: nextActiveProvider,
        };
        const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
        if (shouldRemoveDraft(nextDraft)) {
          delete nextDraftsByThreadKey[threadKey];
        } else {
          nextDraftsByThreadKey[threadKey] = nextDraft;
        }
        return { draftsByThreadKey: nextDraftsByThreadKey };
      });
    },
    setModelOptions: (threadRef, modelOptions) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
      if (threadKey.length === 0) {
        return;
      }
      set((state) => {
        const existing = state.draftsByThreadKey[threadKey];
        if (!existing && (!modelOptions || Object.keys(modelOptions).length === 0)) {
          return state;
        }
        const base = existing ?? createEmptyThreadDraft();
        const nextMap = { ...base.modelSelectionByProvider };
        for (const provider of ["codex", "claudeAgent", "cursor", "opencode"] as const) {
          if (!modelOptions || !(provider in modelOptions)) continue;
          const opts = modelOptions[provider];
          const driverKind = ProviderDriverKind.make(provider);
          const instanceKey = defaultInstanceIdForDriver(driverKind);
          const current = nextMap[instanceKey];
          if (opts && opts.length > 0) {
            nextMap[instanceKey] = createModelSelection(
              instanceKey,
              current?.model ?? DEFAULT_MODEL_BY_PROVIDER[driverKind] ?? DEFAULT_MODEL,
              opts,
            );
          } else if (current?.options) {
            const { options: _, ...rest } = current;
            nextMap[instanceKey] = rest as ModelSelection;
          }
        }
        if (Equal.equals(base.modelSelectionByProvider, nextMap)) {
          return state;
        }
        const nextDraft: ComposerThreadDraftState = {
          ...base,
          modelSelectionByProvider: nextMap,
        };
        const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
        if (shouldRemoveDraft(nextDraft)) {
          delete nextDraftsByThreadKey[threadKey];
        } else {
          nextDraftsByThreadKey[threadKey] = nextDraft;
        }
        return { draftsByThreadKey: nextDraftsByThreadKey };
      });
    },
    setProviderModelOptions: (threadRef, provider, nextProviderOptions, options) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
      if (threadKey.length === 0) {
        return;
      }
      const normalizedProvider = normalizeProviderDriverKind(provider);
      if (normalizedProvider === null) {
        return;
      }
      const instanceKey = options?.instanceId ?? defaultInstanceIdForDriver(normalizedProvider);
      const fallbackModel =
        normalizeModelSlug(options?.model, normalizedProvider) ??
        DEFAULT_MODEL_BY_PROVIDER[normalizedProvider] ??
        DEFAULT_MODEL;
      const providerOpts =
        nextProviderOptions && nextProviderOptions.length > 0 ? nextProviderOptions : undefined;

      set((state) => {
        const existing = state.draftsByThreadKey[threadKey];
        const base = existing ?? createEmptyThreadDraft();

        // Update the map entry for this provider
        const nextMap = { ...base.modelSelectionByProvider };
        const currentForProvider = nextMap[instanceKey];
        if (providerOpts) {
          nextMap[instanceKey] = createModelSelection(
            instanceKey,
            currentForProvider?.model ?? fallbackModel,
            providerOpts,
          );
        } else if (currentForProvider && (currentForProvider.options?.length ?? 0) > 0) {
          const { options: _, ...rest } = currentForProvider;
          nextMap[instanceKey] = rest as ModelSelection;
        }

        // Handle sticky persistence
        let nextStickyMap = state.stickyModelSelectionByProvider;
        let nextStickyActiveProvider = state.stickyActiveProvider;
        if (options?.persistSticky === true) {
          nextStickyMap = { ...state.stickyModelSelectionByProvider };
          const stickyBase =
            nextStickyMap[instanceKey] ??
            base.modelSelectionByProvider[instanceKey] ??
            createModelSelection(instanceKey, fallbackModel);
          if (providerOpts) {
            nextStickyMap[instanceKey] = createModelSelection(
              instanceKey,
              stickyBase.model,
              providerOpts,
            );
          } else if ((stickyBase.options?.length ?? 0) > 0) {
            const { options: _, ...rest } = stickyBase;
            nextStickyMap[instanceKey] = rest as ModelSelection;
          }
          nextStickyActiveProvider = options.instanceId
            ? instanceKey
            : (base.activeProvider ?? instanceKey);
        }

        if (
          Equal.equals(base.modelSelectionByProvider, nextMap) &&
          Equal.equals(state.stickyModelSelectionByProvider, nextStickyMap) &&
          state.stickyActiveProvider === nextStickyActiveProvider
        ) {
          return state;
        }

        const nextDraft: ComposerThreadDraftState = {
          ...base,
          ...(options?.instanceId ? { activeProvider: instanceKey } : {}),
          modelSelectionByProvider: nextMap,
        };
        const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
        if (shouldRemoveDraft(nextDraft)) {
          delete nextDraftsByThreadKey[threadKey];
        } else {
          nextDraftsByThreadKey[threadKey] = nextDraft;
        }

        return {
          draftsByThreadKey: nextDraftsByThreadKey,
          ...(options?.persistSticky === true
            ? {
                stickyModelSelectionByProvider: nextStickyMap,
                stickyActiveProvider: nextStickyActiveProvider,
              }
            : {}),
        };
      });
    },
    setRuntimeMode: (threadRef, runtimeMode) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
      if (threadKey.length === 0) {
        return;
      }
      const nextRuntimeMode = isRuntimeMode(runtimeMode) ? runtimeMode : null;
      set((state) => {
        const existing = state.draftsByThreadKey[threadKey];
        if (!existing && nextRuntimeMode === null) {
          return state;
        }
        const base = existing ?? createEmptyThreadDraft();
        if (base.runtimeMode === nextRuntimeMode) {
          return state;
        }
        const nextDraft: ComposerThreadDraftState = {
          ...base,
          runtimeMode: nextRuntimeMode,
        };
        const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
        if (shouldRemoveDraft(nextDraft)) {
          delete nextDraftsByThreadKey[threadKey];
        } else {
          nextDraftsByThreadKey[threadKey] = nextDraft;
        }
        return { draftsByThreadKey: nextDraftsByThreadKey };
      });
    },
    setInteractionMode: (threadRef, interactionMode) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
      if (threadKey.length === 0) {
        return;
      }
      const nextInteractionMode = isInteractionMode(interactionMode) ? interactionMode : null;
      set((state) => {
        const existing = state.draftsByThreadKey[threadKey];
        if (!existing && nextInteractionMode === null) {
          return state;
        }
        const base = existing ?? createEmptyThreadDraft();
        if (base.interactionMode === nextInteractionMode) {
          return state;
        }
        const nextDraft: ComposerThreadDraftState = {
          ...base,
          interactionMode: nextInteractionMode,
        };
        const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
        if (shouldRemoveDraft(nextDraft)) {
          delete nextDraftsByThreadKey[threadKey];
        } else {
          nextDraftsByThreadKey[threadKey] = nextDraft;
        }
        return { draftsByThreadKey: nextDraftsByThreadKey };
      });
    },
    addImage: (threadRef, image) => {
      // A new-chat composer has a DraftId before it has a server ThreadId.
      // Requiring promotion here made every single-image paste/attachment
      // silently disappear on that draft, even though the batch path can
      // already store images against the draft key directly.
      get().addImages(threadRef, [image]);
    },
    addImages: (threadRef, images) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
      if (threadKey.length === 0 || images.length === 0) {
        return;
      }
      set((state) => {
        const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
        const existingIds = new Set(existing.images.map((image) => image.id));
        const existingDedupKeys = new Set(
          existing.images.map((image) => composerImageDedupKey(image)),
        );
        const acceptedPreviewUrls = new Set(existing.images.map((image) => image.previewUrl));
        const dedupedIncoming: ComposerImageAttachment[] = [];
        for (const image of images) {
          const dedupKey = composerImageDedupKey(image);
          if (existingIds.has(image.id) || existingDedupKeys.has(dedupKey)) {
            // Avoid revoking a blob URL that's still referenced by an accepted image.
            if (!acceptedPreviewUrls.has(image.previewUrl)) {
              revokeObjectPreviewUrl(image.previewUrl);
            }
            continue;
          }
          dedupedIncoming.push(image);
          existingIds.add(image.id);
          existingDedupKeys.add(dedupKey);
          acceptedPreviewUrls.add(image.previewUrl);
        }
        if (dedupedIncoming.length === 0) {
          return state;
        }
        return {
          draftsByThreadKey: {
            ...state.draftsByThreadKey,
            [threadKey]: {
              ...existing,
              images: [...existing.images, ...dedupedIncoming],
            },
          },
        };
      });
    },
    removeImage: (threadRef, imageId) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
      if (threadKey.length === 0) {
        return;
      }
      const existing = get().draftsByThreadKey[threadKey];
      if (!existing) {
        return;
      }
      const removedImage = existing.images.find((image) => image.id === imageId);
      if (removedImage) {
        revokeObjectPreviewUrl(removedImage.previewUrl);
      }
      set((state) => {
        const current = state.draftsByThreadKey[threadKey];
        if (!current) {
          return state;
        }
        const nextDraft: ComposerThreadDraftState = {
          ...current,
          ...retainAttachments(current, (id) => id !== imageId),
        };
        const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
        if (shouldRemoveDraft(nextDraft)) {
          delete nextDraftsByThreadKey[threadKey];
        } else {
          nextDraftsByThreadKey[threadKey] = nextDraft;
        }
        return { draftsByThreadKey: nextDraftsByThreadKey };
      });
    },
    insertTerminalContext: (threadRef, prompt, context, index) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef);
      const threadId = resolveComposerThreadId(get(), threadRef);
      if (!threadKey || !threadId) {
        return false;
      }
      let inserted = false;
      set((state) => {
        const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
        const normalizedContext = normalizeTerminalContextForThread(threadId, context);
        if (!normalizedContext) {
          return state;
        }
        const dedupKey = terminalContextDedupKey(normalizedContext);
        if (
          existing.terminalContexts.some((entry) => entry.id === normalizedContext.id) ||
          existing.terminalContexts.some((entry) => terminalContextDedupKey(entry) === dedupKey)
        ) {
          return state;
        }
        inserted = true;
        const boundedIndex = Math.max(0, Math.min(existing.terminalContexts.length, index));
        const nextDraft: ComposerThreadDraftState = {
          ...existing,
          prompt,
          terminalContexts: [
            ...existing.terminalContexts.slice(0, boundedIndex),
            normalizedContext,
            ...existing.terminalContexts.slice(boundedIndex),
          ],
        };
        return {
          draftsByThreadKey: {
            ...state.draftsByThreadKey,
            [threadKey]: nextDraft,
          },
        };
      });
      return inserted;
    },
    addTerminalContext: (threadRef, context) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef);
      const threadId = resolveComposerThreadId(get(), threadRef);
      if (!threadKey || !threadId) {
        return;
      }
      get().addTerminalContexts(
        typeof threadRef === "string" ? DraftId.make(threadKey) : threadRef,
        [context],
      );
    },
    addTerminalContexts: (threadRef, contexts) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef);
      const threadId = resolveComposerThreadId(get(), threadRef);
      if (!threadKey || !threadId || contexts.length === 0) {
        return;
      }
      set((state) => {
        const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
        const acceptedContexts = normalizeTerminalContextsForThread(threadId, [
          ...existing.terminalContexts,
          ...contexts,
        ]).slice(existing.terminalContexts.length);
        if (acceptedContexts.length === 0) {
          return state;
        }
        return {
          draftsByThreadKey: {
            ...state.draftsByThreadKey,
            [threadKey]: {
              ...existing,
              prompt: ensureInlineTerminalContextPlaceholders(
                existing.prompt,
                existing.terminalContexts.length + acceptedContexts.length,
              ),
              terminalContexts: [...existing.terminalContexts, ...acceptedContexts],
            },
          },
        };
      });
    },
    removeTerminalContext: (threadRef, contextId) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
      if (threadKey.length === 0 || contextId.length === 0) {
        return;
      }
      set((state) => {
        const current = state.draftsByThreadKey[threadKey];
        if (!current) {
          return state;
        }
        const nextDraft: ComposerThreadDraftState = {
          ...current,
          terminalContexts: current.terminalContexts.filter((context) => context.id !== contextId),
        };
        const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
        if (shouldRemoveDraft(nextDraft)) {
          delete nextDraftsByThreadKey[threadKey];
        } else {
          nextDraftsByThreadKey[threadKey] = nextDraft;
        }
        return { draftsByThreadKey: nextDraftsByThreadKey };
      });
    },
    clearTerminalContexts: (threadRef) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
      if (threadKey.length === 0) {
        return;
      }
      set((state) => {
        const current = state.draftsByThreadKey[threadKey];
        if (!current || current.terminalContexts.length === 0) {
          return state;
        }
        const nextDraft: ComposerThreadDraftState = {
          ...current,
          terminalContexts: [],
        };
        const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
        if (shouldRemoveDraft(nextDraft)) {
          delete nextDraftsByThreadKey[threadKey];
        } else {
          nextDraftsByThreadKey[threadKey] = nextDraft;
        }
        return { draftsByThreadKey: nextDraftsByThreadKey };
      });
    },
    addElementContext: (threadRef, selection) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef);
      const threadId = resolveComposerThreadId(get(), threadRef);
      if (!threadKey || !threadId) return false;
      let accepted = false;
      set((state) => {
        const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
        const dedupKey = elementContextDedupKey(selection);
        if (existing.elementContexts.some((entry) => elementContextDedupKey(entry) === dedupKey)) {
          return state;
        }
        accepted = true;
        const draft: ElementContextDraft = {
          ...selection,
          id: newElementContextId(),
          threadId,
          pickedAt: new Date().toISOString(),
        };
        return {
          draftsByThreadKey: {
            ...state.draftsByThreadKey,
            [threadKey]: {
              ...existing,
              elementContexts: [...existing.elementContexts, draft],
            },
          },
        };
      });
      return accepted;
    },
    setElementContexts: (threadRef, contexts) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef);
      if (!threadKey) return;
      set((state) => {
        const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
        const nextDraft: ComposerThreadDraftState = {
          ...existing,
          elementContexts: [...contexts],
        };
        const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
        if (shouldRemoveDraft(nextDraft)) {
          delete nextDraftsByThreadKey[threadKey];
        } else {
          nextDraftsByThreadKey[threadKey] = nextDraft;
        }
        return { draftsByThreadKey: nextDraftsByThreadKey };
      });
    },
    removeElementContext: (threadRef, contextId) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
      if (threadKey.length === 0 || contextId.length === 0) return;
      set((state) => {
        const current = state.draftsByThreadKey[threadKey];
        if (!current) return state;
        const filtered = current.elementContexts.filter((entry) => entry.id !== contextId);
        if (filtered.length === current.elementContexts.length) return state;
        const nextDraft: ComposerThreadDraftState = {
          ...current,
          elementContexts: filtered,
        };
        const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
        if (shouldRemoveDraft(nextDraft)) {
          delete nextDraftsByThreadKey[threadKey];
        } else {
          nextDraftsByThreadKey[threadKey] = nextDraft;
        }
        return { draftsByThreadKey: nextDraftsByThreadKey };
      });
    },
    clearElementContexts: (threadRef) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
      if (threadKey.length === 0) return;
      set((state) => {
        const current = state.draftsByThreadKey[threadKey];
        if (!current || current.elementContexts.length === 0) return state;
        const nextDraft: ComposerThreadDraftState = {
          ...current,
          elementContexts: [],
        };
        const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
        if (shouldRemoveDraft(nextDraft)) {
          delete nextDraftsByThreadKey[threadKey];
        } else {
          nextDraftsByThreadKey[threadKey] = nextDraft;
        }
        return { draftsByThreadKey: nextDraftsByThreadKey };
      });
    },
    addPreviewAnnotation: (threadRef, annotation) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef);
      if (!threadKey) return;
      set((state) => {
        const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
        const nextAnnotations = existing.previewAnnotations.filter(
          (entry) => entry.id !== annotation.id,
        );
        const compactAnnotation: PreviewAnnotationPayload = {
          ...annotation,
          screenshot: annotation.screenshot ? { ...annotation.screenshot, dataUrl: "" } : null,
        };
        return {
          draftsByThreadKey: {
            ...state.draftsByThreadKey,
            [threadKey]: {
              ...existing,
              previewAnnotations: [...nextAnnotations, compactAnnotation],
            },
          },
        };
      });
    },
    setPreviewAnnotations: (threadRef, annotations) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef);
      if (!threadKey) return;
      set((state) => {
        const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
        return {
          draftsByThreadKey: {
            ...state.draftsByThreadKey,
            [threadKey]: { ...existing, previewAnnotations: [...annotations] },
          },
        };
      });
    },
    removePreviewAnnotation: (threadRef, annotationId) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef);
      if (!threadKey || !annotationId) return;
      set((state) => {
        const current = state.draftsByThreadKey[threadKey];
        if (!current) return state;
        const previewAnnotations = current.previewAnnotations.filter(
          (entry) => entry.id !== annotationId,
        );
        if (previewAnnotations.length === current.previewAnnotations.length) return state;
        const nextDraft = {
          ...current,
          previewAnnotations,
          ...retainAttachments(current, (id) => id !== annotationId),
        };
        const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
        if (shouldRemoveDraft(nextDraft)) delete nextDraftsByThreadKey[threadKey];
        else nextDraftsByThreadKey[threadKey] = nextDraft;
        return { draftsByThreadKey: nextDraftsByThreadKey };
      });
    },
    addReviewComment: (threadRef, comment) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef);
      if (!threadKey || !isReviewCommentContext(comment)) return;
      set((state) => {
        const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
        const reviewComments = existing.reviewComments.filter((entry) => entry.id !== comment.id);
        return {
          draftsByThreadKey: {
            ...state.draftsByThreadKey,
            [threadKey]: {
              ...existing,
              reviewComments: [...reviewComments, { ...comment }],
            },
          },
        };
      });
    },
    setReviewComments: (threadRef, comments) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef);
      if (!threadKey) return;
      const reviewComments = comments
        .filter(isReviewCommentContext)
        .map((comment) => ({ ...comment }));
      set((state) => {
        const existing = state.draftsByThreadKey[threadKey] ?? createEmptyThreadDraft();
        const nextDraft = { ...existing, reviewComments };
        const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
        if (shouldRemoveDraft(nextDraft)) delete nextDraftsByThreadKey[threadKey];
        else nextDraftsByThreadKey[threadKey] = nextDraft;
        return { draftsByThreadKey: nextDraftsByThreadKey };
      });
    },
    removeReviewComment: (threadRef, commentId) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef);
      if (!threadKey || !commentId) return;
      set((state) => {
        const current = state.draftsByThreadKey[threadKey];
        if (!current) return state;
        const reviewComments = current.reviewComments.filter((entry) => entry.id !== commentId);
        if (reviewComments.length === current.reviewComments.length) return state;
        const nextDraft = { ...current, reviewComments };
        const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
        if (shouldRemoveDraft(nextDraft)) delete nextDraftsByThreadKey[threadKey];
        else nextDraftsByThreadKey[threadKey] = nextDraft;
        return { draftsByThreadKey: nextDraftsByThreadKey };
      });
    },
    clearPersistedAttachments: (threadRef) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
      if (threadKey.length === 0) {
        return;
      }
      set((state) => {
        const current = state.draftsByThreadKey[threadKey];
        if (!current) {
          return state;
        }
        const nextDraft: ComposerThreadDraftState = {
          ...current,
          pendingAttachments: null,
          persistedAttachments: [],
          nonPersistedImageIds: current.images.map((image) => image.id),
        };
        const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
        if (shouldRemoveDraft(nextDraft)) {
          delete nextDraftsByThreadKey[threadKey];
        } else {
          nextDraftsByThreadKey[threadKey] = nextDraft;
        }
        return { draftsByThreadKey: nextDraftsByThreadKey };
      });
    },
    syncPersistedAttachments: (threadRef, attachments) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef);
      if (!threadKey) {
        return;
      }
      const current = get().draftsByThreadKey[threadKey];
      if (!current?.images.length) return;

      // File reads can finish after a removal or another batch. Only stage live files,
      // retaining any previous serialization for a file missing from this batch.
      const byId = new Map(
        (current.pendingAttachments ?? current.persistedAttachments).map((file) => [file.id, file]),
      );
      for (const file of attachments) byId.set(file.id, file);
      const pendingAttachments = current.images.flatMap((image) => byId.get(image.id) ?? []);
      const persistedAttachments = current.persistedAttachments.filter((file) =>
        Equal.equals(file, byId.get(file.id)),
      );
      const savedIds = new Set(persistedAttachments.map((file) => file.id));
      set((state) => ({
        draftsByThreadKey: {
          ...state.draftsByThreadKey,
          [threadKey]: {
            ...current,
            pendingAttachments,
            persistedAttachments,
            nonPersistedImageIds: current.images
              .filter((image) => !savedIds.has(image.id))
              .map((image) => image.id),
          },
        },
      }));
      Promise.resolve().then(() => {
        if (get().draftsByThreadKey[threadKey]?.pendingAttachments === pendingAttachments) {
          composerDebouncedStorage.flush();
        }
      });
    },
    clearComposerContent: (threadRef) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
      if (threadKey.length === 0) {
        return;
      }
      set((state) => {
        const current = state.draftsByThreadKey[threadKey];
        if (!current) {
          return state;
        }
        const nextDraft: ComposerThreadDraftState = {
          ...current,
          prompt: "",
          images: [],
          nonPersistedImageIds: [],
          pendingAttachments: null,
          persistedAttachments: [],
          terminalContexts: [],
          elementContexts: [],
          previewAnnotations: [],
          reviewComments: [],
        };
        const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
        if (shouldRemoveDraft(nextDraft)) {
          delete nextDraftsByThreadKey[threadKey];
        } else {
          nextDraftsByThreadKey[threadKey] = nextDraft;
        }
        return { draftsByThreadKey: nextDraftsByThreadKey };
      });
    },
    clearComposerPromptAndImages: (threadRef) => {
      const threadKey = resolveComposerDraftKey(get(), threadRef) ?? "";
      if (threadKey.length === 0) {
        return;
      }
      set((state) => {
        const current = state.draftsByThreadKey[threadKey];
        if (!current) {
          return state;
        }
        const retainedAudio = current.images.filter((image) => image.type === "audio");
        const retainedAudioIds = new Set(retainedAudio.map((image) => image.id));
        for (const image of current.images) {
          if (!retainedAudioIds.has(image.id)) {
            revokeObjectPreviewUrl(image.previewUrl);
          }
        }
        const nextDraft: ComposerThreadDraftState = {
          ...current,
          prompt: ensureInlineTerminalContextPlaceholders("", current.terminalContexts.length),
          ...retainAttachments(current, (id) => retainedAudioIds.has(id)),
        };
        const nextDraftsByThreadKey = { ...state.draftsByThreadKey };
        if (shouldRemoveDraft(nextDraft)) {
          delete nextDraftsByThreadKey[threadKey];
        } else {
          nextDraftsByThreadKey[threadKey] = nextDraft;
        }
        return { draftsByThreadKey: nextDraftsByThreadKey };
      });
    },
  };
}
