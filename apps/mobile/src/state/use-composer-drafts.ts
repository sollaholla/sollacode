import { useAtomValue } from "@effect/atom-react";
import {
  appendComposerDraftAttachmentsState,
  appendComposerDraftTextState,
  clearComposerDraftContentState,
  clearComposerDraftState,
  countSkippedComposerDraftAttachments,
  createPersistedComposerDraftsDocument,
  decodePersistedComposerDrafts,
  EMPTY_COMPOSER_DRAFT,
  hydrateComposerDraftsState,
  isComposerDraftEmpty,
  mergeComposerDraftContentState,
  normalizeComposerDraft,
  removeComposerDraftAttachmentState,
  removeComposerDraftsForEnvironment,
  replaceComposerDraftAttachmentsState,
  restoreComposerDraftSnapshotState,
  setComposerDraftTextState,
  updateComposerDraftSettingsState,
  type ComposerDraft,
  type ComposerDraftContent,
  type ComposerDraftSettingsUpdate,
  type ComposerDraftWorkspaceSelection,
} from "@t3tools/client-runtime/state/composer-drafts";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useEffect } from "react";
import { Atom } from "effect/unstable/reactivity";

import type { DraftComposerImageAttachment } from "../lib/composerImages";
import { SerializedAsyncQueue } from "../lib/serialized-async-queue";
import { appAtomRegistry } from "./atom-registry";

export {
  clearComposerDraftContentState,
  decodePersistedComposerDrafts,
  isComposerDraftEmpty,
  mergeComposerDraftContentState,
  removeComposerDraftsForEnvironment,
  restoreComposerDraftSnapshotState,
  type ComposerDraft,
  type ComposerDraftContent,
  type ComposerDraftSettingsUpdate,
  type ComposerDraftWorkspaceSelection,
};

const COMPOSER_DRAFTS_DIRECTORY = "composer-drafts";
const COMPOSER_DRAFTS_FILE = "drafts.json";
const COMPOSER_DRAFTS_TEMP_FILE = "drafts.json.tmp";
const COMPOSER_DRAFTS_CORRUPT_FILE = "drafts.json.corrupt";
const PERSIST_DEBOUNCE_MS = 200;

export class ComposerDraftPersistenceError extends Schema.TaggedErrorClass<ComposerDraftPersistenceError>()(
  "ComposerDraftPersistenceError",
  {
    operation: Schema.Literals(["open", "read", "decode", "encode", "write", "hydrate"]),
    directory: Schema.String,
    fileName: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Composer draft persistence operation ${this.operation} failed for ${this.directory}/${this.fileName}.`;
  }
}

export const composerDraftsAtom = Atom.make<Record<string, ComposerDraft>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:composer-drafts"),
);

let loadPromise: Promise<void> | null = null;
let hydrationState: "idle" | "loading" | "ready" | "failed" = "idle";
let persistTimer: ReturnType<typeof setTimeout> | null = null;
const persistenceQueue = new SerializedAsyncQueue();

export function getComposerDraftSnapshot(draftKey: string): ComposerDraft {
  return normalizeComposerDraft(appAtomRegistry.get(composerDraftsAtom)[draftKey]);
}

async function getComposerDraftsFiles() {
  const { Directory, File, Paths } = await import("expo-file-system");
  const directory = new Directory(Paths.document, COMPOSER_DRAFTS_DIRECTORY);
  directory.create({ idempotent: true, intermediates: true });
  return {
    file: new File(directory, COMPOSER_DRAFTS_FILE),
    tempFile: new File(directory, COMPOSER_DRAFTS_TEMP_FILE),
    corruptFile: new File(directory, COMPOSER_DRAFTS_CORRUPT_FILE),
  } as const;
}

async function loadPersistedComposerDrafts(): Promise<
  { readonly ok: true; readonly drafts: Record<string, ComposerDraft> } | { readonly ok: false }
> {
  let operation: ComposerDraftPersistenceError["operation"] = "open";
  let files: Awaited<ReturnType<typeof getComposerDraftsFiles>> | null = null;
  try {
    files = await getComposerDraftsFiles();
    if (!files.file.exists) {
      return { ok: true, drafts: {} };
    }
    operation = "read";
    const raw = await files.file.text();
    operation = "decode";
    return { ok: true, drafts: decodePersistedComposerDrafts(JSON.parse(raw) as unknown) };
  } catch (cause) {
    console.warn(
      "[composer-drafts] ignored persisted draft failure",
      new ComposerDraftPersistenceError({
        operation,
        directory: COMPOSER_DRAFTS_DIRECTORY,
        fileName: COMPOSER_DRAFTS_FILE,
        cause,
      }),
    );
    if (operation === "decode") {
      // Permanent JSON/schema corruption (e.g., an interrupted write): move the
      // broken file aside and reset to `{}` so future edits and Share Sheet
      // imports recover instead of staying permanently locked out.
      try {
        if (files && typeof files.file.move === "function") {
          await files.file.move(files.corruptFile, { overwrite: true });
        }
      } catch {
        // Best-effort quarantine; resetting hydration still restores durability.
      }
      return { ok: true, drafts: {} };
    }
    // Transient open/read failure: keep the intact file on disk and refuse to
    // overwrite it until a subsequent retry hydrates cleanly.
    return { ok: false };
  }
}

async function writePersistedComposerDrafts(drafts: Record<string, ComposerDraft>): Promise<void> {
  let operation: ComposerDraftPersistenceError["operation"] = "open";
  try {
    const { file, tempFile } = await getComposerDraftsFiles();
    operation = "encode";
    const encoded = JSON.stringify(createPersistedComposerDraftsDocument(drafts));
    operation = "write";
    if (typeof tempFile.move === "function") {
      tempFile.create({ intermediates: true, overwrite: true });
      tempFile.write(encoded);
      await tempFile.move(file, { overwrite: true });
      return;
    }
    if (!file.exists) {
      file.create({ intermediates: true, overwrite: true });
    }
    file.write(encoded);
  } catch (cause) {
    throw new ComposerDraftPersistenceError({
      operation,
      directory: COMPOSER_DRAFTS_DIRECTORY,
      fileName: COMPOSER_DRAFTS_FILE,
      cause,
    });
  }
}

async function saveLatestPersistedComposerDrafts(): Promise<void> {
  try {
    // Wait for cold-start hydration before writing so an early edit merges
    // with pre-existing disk drafts rather than overwriting them with a partial map.
    ensureComposerDraftsLoaded();
    if (loadPromise !== null) {
      await loadPromise;
    }
    if (hydrationState !== "ready") {
      // Refuse to clobber `drafts.json` when initial hydration failed due to a
      // transient read/decode error; in-memory edits stay alive and retry later.
      return;
    }
    await persistenceQueue.run(() =>
      writePersistedComposerDrafts(appAtomRegistry.get(composerDraftsAtom)),
    );
  } catch (error) {
    console.warn("[composer-drafts] failed to persist drafts", error);
    // Draft persistence is best-effort; in-memory drafts still keep working.
  }
}

function schedulePersistComposerDrafts(): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
  }
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void saveLatestPersistedComposerDrafts();
  }, PERSIST_DEBOUNCE_MS);
}

export function ensureComposerDraftsLoaded(): void {
  if (hydrationState === "ready" || loadPromise !== null) {
    return;
  }
  hydrationState = "loading";
  loadPromise = loadPersistedComposerDrafts()
    .then((result) => {
      if (!result.ok) {
        hydrationState = "failed";
        loadPromise = null;
        return;
      }
      const current = appAtomRegistry.get(composerDraftsAtom);
      const next = hydrateComposerDraftsState(result.drafts, current);
      if (next !== current) {
        appAtomRegistry.set(composerDraftsAtom, next);
      }
      hydrationState = "ready";
    })
    .catch((cause) => {
      hydrationState = "failed";
      loadPromise = null;
      console.warn(
        "[composer-drafts] failed to hydrate drafts",
        new ComposerDraftPersistenceError({
          operation: "hydrate",
          directory: COMPOSER_DRAFTS_DIRECTORY,
          fileName: COMPOSER_DRAFTS_FILE,
          cause,
        }),
      );
      // Draft loading is best-effort; in-memory drafts still keep working.
    });
}

function updateComposerDrafts(
  update: (current: Record<string, ComposerDraft>) => Record<string, ComposerDraft>,
): void {
  ensureComposerDraftsLoaded();
  const next = update(appAtomRegistry.get(composerDraftsAtom));
  appAtomRegistry.set(composerDraftsAtom, next);
  schedulePersistComposerDrafts();
}

export function setComposerDraftText(draftKey: string, value: string): void {
  updateComposerDrafts((current) => setComposerDraftTextState(current, draftKey, value));
}

/**
 * Applies an intent to the latest durable draft. This is used by navigation
 * actions such as Waiting on you → Follow up, where the destination composer
 * may not be mounted yet and a cold-start draft may still be hydrating.
 */
export async function transformComposerDraftText(
  draftKey: string,
  transform: (current: string) => string,
): Promise<void> {
  ensureComposerDraftsLoaded();
  if (loadPromise !== null) await loadPromise;
  const current = getComposerDraftSnapshot(draftKey).text;
  const next = transform(current);
  if (next !== current) setComposerDraftText(draftKey, next);
}

export function appendComposerDraftText(draftKey: string, value: string): void {
  updateComposerDrafts((current) => appendComposerDraftTextState(current, draftKey, value));
}

export function appendComposerDraftAttachments(
  draftKey: string,
  attachments: ReadonlyArray<DraftComposerImageAttachment>,
): void {
  if (attachments.length === 0) {
    return;
  }
  updateComposerDrafts((current) =>
    appendComposerDraftAttachmentsState(current, draftKey, attachments),
  );
}

export function replaceComposerDraftAttachments(
  draftKey: string,
  attachments: ReadonlyArray<DraftComposerImageAttachment>,
): void {
  updateComposerDrafts((current) =>
    replaceComposerDraftAttachmentsState(current, draftKey, attachments),
  );
}

export function removeComposerDraftAttachment(draftKey: string, imageId: string): void {
  updateComposerDrafts((current) => removeComposerDraftAttachmentState(current, draftKey, imageId));
}

export function updateComposerDraftSettings(
  draftKey: string,
  settings: Partial<ComposerDraftSettingsUpdate>,
): void {
  updateComposerDrafts((current) => updateComposerDraftSettingsState(current, draftKey, settings));
}

/**
 * Atomically moves an incoming share into a project-scoped composer draft.
 * The durable write happens before the share inbox item can be acknowledged.
 */
export async function mergeComposerDraftContent(
  draftKey: string,
  content: ComposerDraftContent,
): Promise<{ readonly skippedAttachmentCount: number }> {
  ensureComposerDraftsLoaded();
  if (loadPromise !== null) {
    await loadPromise;
  }
  if (hydrationState !== "ready") {
    throw new ComposerDraftPersistenceError({
      operation: "hydrate",
      directory: COMPOSER_DRAFTS_DIRECTORY,
      fileName: COMPOSER_DRAFTS_FILE,
      cause: new Error("Composer drafts could not be hydrated from disk."),
    });
  }
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  const current = appAtomRegistry.get(composerDraftsAtom);
  const next = mergeComposerDraftContentState(current, draftKey, content);
  const skippedAttachmentCount = countSkippedComposerDraftAttachments(
    current[draftKey],
    next[draftKey],
    content.attachments,
  );
  // Publish the content and its import receipt together before the filesystem
  // await. Typing during persistence then builds on the receipt-bearing state,
  // and reading the live atom inside the queue prevents overwriting newer edits.
  if (next !== current) {
    appAtomRegistry.set(composerDraftsAtom, next);
  }
  await persistenceQueue.run(() =>
    writePersistedComposerDrafts(appAtomRegistry.get(composerDraftsAtom)),
  );
  return { skippedAttachmentCount };
}

/** Restores the exact content/settings captured before an interrupted import. */
export async function restoreComposerDraftSnapshot(
  draftKey: string,
  snapshot: ComposerDraft,
): Promise<void> {
  ensureComposerDraftsLoaded();
  if (loadPromise !== null) {
    await loadPromise;
  }
  if (hydrationState !== "ready") {
    throw new ComposerDraftPersistenceError({
      operation: "hydrate",
      directory: COMPOSER_DRAFTS_DIRECTORY,
      fileName: COMPOSER_DRAFTS_FILE,
      cause: new Error("Composer drafts could not be hydrated from disk."),
    });
  }
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  const next = restoreComposerDraftSnapshotState(
    appAtomRegistry.get(composerDraftsAtom),
    draftKey,
    snapshot,
  );
  appAtomRegistry.set(composerDraftsAtom, next);
  await persistenceQueue.run(() =>
    writePersistedComposerDrafts(appAtomRegistry.get(composerDraftsAtom)),
  );
}

export function clearComposerDraftContent(draftKey: string): void {
  updateComposerDrafts((current) => clearComposerDraftContentState(current, draftKey));
}

export function clearComposerDraft(draftKey: string): void {
  updateComposerDrafts((current) => clearComposerDraftState(current, draftKey));
}

export async function clearComposerDraftsEnvironment(environmentId: EnvironmentId): Promise<void> {
  ensureComposerDraftsLoaded();
  if (loadPromise !== null) {
    await loadPromise;
  }

  const next = removeComposerDraftsForEnvironment(
    appAtomRegistry.get(composerDraftsAtom),
    environmentId,
  );

  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  appAtomRegistry.set(composerDraftsAtom, next);
  if (hydrationState !== "ready") {
    return;
  }
  await persistenceQueue.run(() =>
    writePersistedComposerDrafts(appAtomRegistry.get(composerDraftsAtom)),
  );
}

const emptyComposerDraftAtom = Atom.make<ComposerDraft>(EMPTY_COMPOSER_DRAFT);
const composerDraftByKeyFamily = Atom.family((draftKey: string) =>
  Atom.map(composerDraftsAtom, (drafts) => drafts[draftKey] ?? EMPTY_COMPOSER_DRAFT),
);

export function useComposerDraft(draftKey: string | null): ComposerDraft {
  const draft = useAtomValue(
    draftKey ? composerDraftByKeyFamily(draftKey) : emptyComposerDraftAtom,
  );
  useEffect(() => {
    ensureComposerDraftsLoaded();
  }, []);
  return draft;
}
