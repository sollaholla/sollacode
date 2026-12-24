import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  VIBE_DEFAULT_TAGS,
  VIBE_MAX_ALLOWED_TAGS,
  VIBE_TAG_MAX_LENGTH,
  type EnvironmentId,
  type ProjectId,
  type VibeItem,
  type VibeTag,
  type VibeTagStylesMap,
} from "@t3tools/contracts";
import {
  normalizeVibeAllowedTags,
  resolveVibeAllowedTags,
  VIBE_RESERVED_TAG_NAMES,
} from "@t3tools/shared/vibe";
import { PlusIcon, RotateCcwIcon, TagIcon, XIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { vibeEnvironment } from "../../state/vibe";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { usePendingActionGuard } from "./usePendingActionGuard";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { VIBE_COMPACT_INPUT_CLASS, VIBE_COMPACT_INPUT_INNER_CLASS } from "./vibeFieldStyles";
import { collectBoardLegacyTags, resolveCustomTagPresentation } from "./vibeTags";

function sameTagList(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  return left.length === right.length && left.every((tag, index) => tag === right[index]);
}

export function VibeManageTagsDialog({
  open,
  onOpenChange,
  environmentId,
  projectId,
  allowedTags,
  tagStyles,
  items,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly allowedTags: ReadonlyArray<VibeTag> | null | undefined;
  readonly tagStyles: VibeTagStylesMap | undefined;
  readonly items: ReadonlyArray<VibeItem>;
}) {
  const updateBoard = useAtomCommand(vibeEnvironment.updateBoard, { reportFailure: false });

  const effectiveSaved = useMemo(() => resolveVibeAllowedTags(allowedTags), [allowedTags]);
  const [draftTags, setDraftTags] = useState<ReadonlyArray<VibeTag>>(effectiveSaved);
  const [newTagInput, setNewTagInput] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const saveGuard = usePendingActionGuard();
  const saving = saveGuard.isPending("save");
  const wasOpenRef = useRef(false);

  useEffect(() => {
    const opening = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!opening) return;
    setDraftTags(effectiveSaved);
    setNewTagInput("");
    setValidationError(null);
  }, [effectiveSaved, open]);

  const legacyTags = useMemo(() => collectBoardLegacyTags(items, draftTags), [draftTags, items]);
  const isDirty = !sameTagList(draftTags, effectiveSaved);
  const matchesDefaults = sameTagList(draftTags, VIBE_DEFAULT_TAGS);
  const canResetDefaults = !matchesDefaults || allowedTags != null;
  const hasChanges = isDirty || (matchesDefaults && allowedTags != null);

  function addDraftAllowedTag(raw: string) {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();
    if (draftTags.some((existing) => existing.toLowerCase() === lower)) {
      setValidationError(`"${lower}" is already in this board's curated tag list.`);
      return;
    }
    const checked = normalizeVibeAllowedTags([...draftTags, trimmed]);
    if (!checked.ok) {
      setValidationError(checked.detail);
      return;
    }
    setDraftTags(checked.tags);
    setNewTagInput("");
    setValidationError(null);
  }

  function removeDraftAllowedTag(tagToRemove: VibeTag) {
    if (draftTags.length <= 1) {
      setValidationError("Keep at least one curated tag, or reset to defaults.");
      return;
    }
    setDraftTags((prev) => prev.filter((tag) => tag !== tagToRemove));
    setValidationError(null);
  }

  async function persistAllowedTags(): Promise<boolean> {
    const checked = normalizeVibeAllowedTags(draftTags);
    if (!checked.ok) {
      setValidationError(checked.detail);
      return false;
    }
    const payload = sameTagList(checked.tags, VIBE_DEFAULT_TAGS) ? null : checked.tags;
    const result = await updateBoard({
      environmentId,
      input: { projectId, allowedTags: payload },
    });
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      const message = failure instanceof Error ? failure.message : String(failure);
      setValidationError(message);
      toastManager.add({
        type: "error",
        title: "Could not save curated tags",
        description: message,
      });
      return false;
    }
    return true;
  }

  async function handleSave() {
    await saveGuard.run("save", async () => {
      const ok = await persistAllowedTags();
      if (ok) onOpenChange(false);
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 pr-8 text-base">
            <TagIcon className="size-4 shrink-0 text-muted-foreground" />
            Curated agent tags
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed">
            Vibe agents and Auto intake can only apply tags from this list. Item types and
            priorities remain separate fields.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">Allowed tags</span>
              <span className="text-caption tabular-nums text-muted-foreground">
                {draftTags.length} / {VIBE_MAX_ALLOWED_TAGS}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-border/75 bg-muted/20 p-2.5">
              {draftTags.map((tag) => (
                <span
                  key={tag}
                  className={cn(
                    "inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-caption font-medium",
                    resolveCustomTagPresentation(tag, tagStyles).badgeClassName,
                  )}
                >
                  <span className="min-w-0 truncate">{tag}</span>
                  <button
                    type="button"
                    disabled={draftTags.length <= 1 || saving}
                    aria-label={`Remove curated tag ${tag}`}
                    onClick={() => removeDraftAllowedTag(tag)}
                    className="grid size-4 shrink-0 place-items-center rounded-full opacity-70 hover:opacity-100 disabled:pointer-events-none disabled:opacity-35"
                  >
                    <XIcon className="size-2.5" />
                  </button>
                </span>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <Input
                size="sm"
                value={newTagInput}
                onChange={(event) => {
                  setNewTagInput(event.target.value);
                  if (validationError) setValidationError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === ",") {
                    event.preventDefault();
                    addDraftAllowedTag(newTagInput);
                  }
                }}
                maxLength={VIBE_TAG_MAX_LENGTH}
                disabled={saving || draftTags.length >= VIBE_MAX_ALLOWED_TAGS}
                placeholder="Add curated tag (e.g. rendering, shaders)"
                aria-label="Add curated tag"
                className={cn(
                  VIBE_COMPACT_INPUT_CLASS,
                  "min-w-0 flex-1 sm:max-md:[&_input]:text-base",
                )}
                inputClassName={VIBE_COMPACT_INPUT_INNER_CLASS}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={
                  saving ||
                  newTagInput.trim().length === 0 ||
                  draftTags.length >= VIBE_MAX_ALLOWED_TAGS
                }
                onClick={() => addDraftAllowedTag(newTagInput)}
              >
                <PlusIcon className="size-3.5" />
                Add
              </Button>
            </div>
            {validationError ? (
              <p role="alert" className="text-xs text-destructive">
                {validationError}
              </p>
            ) : null}
          </div>

          {legacyTags.length > 0 ? (
            <div className="flex flex-col gap-2 rounded-xl border border-dashed border-border/80 bg-muted/15 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-foreground">
                    Legacy tags on existing items ({legacyTags.length})
                  </div>
                  <p className="text-caption leading-snug text-muted-foreground">
                    Still displayed and filterable. Allow tags you want to keep, or edit and rename
                    them directly.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {legacyTags.map((entry) => {
                  const isReserved = VIBE_RESERVED_TAG_NAMES.has(entry.lower);
                  const canPromote =
                    !isReserved && draftTags.length < VIBE_MAX_ALLOWED_TAGS && !saving;
                  return (
                    <span
                      key={entry.lower}
                      className={cn(
                        "inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-dashed px-2 py-0.5 text-caption font-medium",
                        resolveCustomTagPresentation(entry.display, tagStyles).badgeClassName,
                      )}
                      title={
                        isReserved
                          ? "Duplicates an itemType or priority label — edit or rename this tag directly instead"
                          : `${entry.display} (${entry.count} ${entry.count === 1 ? "item" : "items"})`
                      }
                    >
                      <span className="min-w-0 truncate">{entry.display}</span>
                      <span className="shrink-0 rounded-full bg-background/55 px-1 text-micro font-semibold tabular-nums">
                        {entry.count}
                      </span>
                      {canPromote ? (
                        <button
                          type="button"
                          aria-label={`Allow legacy tag ${entry.display}`}
                          onClick={() => addDraftAllowedTag(entry.display)}
                          className="inline-flex shrink-0 items-center rounded-full bg-background/70 px-1.5 text-micro font-semibold text-foreground transition-colors hover:bg-background"
                        >
                          + Allow
                        </button>
                      ) : null}
                    </span>
                  );
                })}
              </div>
            </div>
          ) : null}
        </DialogPanel>
        <DialogFooter className="flex-row flex-wrap items-center justify-between gap-2 sm:justify-between">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={saving || !canResetDefaults}
            onClick={() => {
              setDraftTags(VIBE_DEFAULT_TAGS);
              setValidationError(null);
            }}
          >
            <RotateCcwIcon className="size-3.5" />
            Reset defaults
          </Button>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={saving}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={saving || draftTags.length === 0 || !hasChanges}
              onClick={() => void handleSave()}
            >
              {saving ? "Saving…" : "Save"}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
