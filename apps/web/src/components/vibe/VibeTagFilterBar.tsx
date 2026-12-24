import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  VIBE_ITEM_PRIORITIES,
  VIBE_ITEM_TYPES,
  VIBE_TAG_COLORS,
  VIBE_TAG_MAX_LENGTH,
  type EnvironmentId,
  type ProjectId,
  type VibeItem,
  type VibeItemPriority,
  type VibeItemType,
  type VibeTag,
  type VibeTagColor,
  type VibeTagStyle,
  type VibeTagStylesMap,
} from "@t3tools/contracts";
import { resolveVibeAllowedTags } from "@t3tools/shared/vibe";
import {
  CheckIcon,
  ChevronUpIcon,
  PencilIcon,
  RotateCcwIcon,
  SlidersHorizontalIcon,
  TagIcon,
  XIcon,
} from "lucide-react";
import { useMemo, useRef, useState, type RefObject } from "react";

import { cn } from "../../lib/utils";
import { vibeEnvironment } from "../../state/vibe";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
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
import { VIBE_COMPACT_INPUT_CLASS, VIBE_COMPACT_INPUT_INNER_CLASS } from "./vibeFieldStyles";
import { toastManager } from "../ui/toast";
import {
  resolveCustomTagPresentation,
  resolveItemTypePresentation,
  resolvePriorityPresentation,
  VIBE_ITEM_TYPE_META,
  VIBE_PRIORITY_META,
  VIBE_TAG_COLOR_PALETTE,
} from "./vibeTags";

export interface VibeTagFilterState {
  readonly priorities: ReadonlySet<VibeItemPriority>;
  readonly types: ReadonlySet<VibeItemType>;
  readonly tags: ReadonlySet<string>;
}

export const EMPTY_VIBE_TAG_FILTER: VibeTagFilterState = {
  priorities: new Set(),
  types: new Set(),
  tags: new Set(),
};

export function activeVibeTagFilterCount(filter: VibeTagFilterState): number {
  return filter.priorities.size + filter.types.size + filter.tags.size;
}

export function hasActiveVibeTagFilter(filter: VibeTagFilterState): boolean {
  return activeVibeTagFilterCount(filter) > 0;
}

export function itemMatchesVibeTagFilter(item: VibeItem, filter: VibeTagFilterState): boolean {
  if (filter.priorities.size > 0) {
    if (!item.priority || !filter.priorities.has(item.priority)) return false;
  }
  if (filter.types.size > 0) {
    if (!item.itemType || !filter.types.has(item.itemType)) return false;
  }
  if (filter.tags.size > 0) {
    const itemTags = (item.tags ?? []).map((tag) => tag.trim().toLowerCase());
    if (!itemTags.some((tag) => filter.tags.has(tag))) return false;
  }
  return true;
}

type EditableTagTarget =
  | {
      readonly kind: "priority";
      readonly key: VibeItemPriority;
      readonly currentLabel: string;
      readonly defaultLabel: string;
      readonly currentColor: VibeTagColor;
    }
  | {
      readonly kind: "type";
      readonly key: VibeItemType;
      readonly currentLabel: string;
      readonly defaultLabel: string;
      readonly currentColor: VibeTagColor;
    }
  | {
      readonly kind: "tag";
      readonly key: string;
      readonly originalTag: VibeTag;
      readonly currentLabel: string;
      readonly currentColor: VibeTagColor;
    };

export function VibeTagFilterBar({
  environmentId,
  projectId,
  items,
  filteredCount,
  tagStyles,
  allowedTags,
  filter,
  onChangeFilter,
  onOpenManageTags,
  desktopOpen,
  onDesktopOpenChange,
  desktopToggleRef,
  mobilePopupOpen,
  onMobilePopupOpenChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly items: ReadonlyArray<VibeItem>;
  readonly filteredCount: number;
  readonly tagStyles: VibeTagStylesMap | undefined;
  readonly allowedTags?: ReadonlyArray<VibeTag> | null | undefined;
  readonly filter: VibeTagFilterState;
  readonly onChangeFilter: (next: VibeTagFilterState) => void;
  readonly onOpenManageTags?: (() => void) | undefined;
  readonly desktopOpen?: boolean;
  readonly onDesktopOpenChange?: (open: boolean) => void;
  readonly desktopToggleRef?: RefObject<HTMLButtonElement | null>;
  readonly mobilePopupOpen?: boolean;
  readonly onMobilePopupOpenChange?: (open: boolean) => void;
}) {
  const updateBoard = useAtomCommand(vibeEnvironment.updateBoard, { reportFailure: false });
  const renameTag = useAtomCommand(vibeEnvironment.renameTag, { reportFailure: false });

  const filterDoneRef = useRef<HTMLButtonElement>(null);
  const editTriggerRef = useRef<HTMLButtonElement>(null);
  const desktopFilterRef = useRef<HTMLDivElement>(null);
  const standaloneToggleRef = useRef<HTMLButtonElement>(null);
  const [uncontrolledDesktopOpen, setUncontrolledDesktopOpen] = useState(false);
  const [mobileEditTags, setMobileEditTags] = useState(false);
  const isDesktopControlled = desktopOpen !== undefined;
  const isDesktopOpen = isDesktopControlled ? desktopOpen : uncontrolledDesktopOpen;
  const setDesktopOpen = (next: boolean) => {
    if (isDesktopControlled) {
      onDesktopOpenChange?.(next);
    } else {
      setUncontrolledDesktopOpen(next);
    }
  };
  const resolveDesktopToggleElement = () =>
    desktopToggleRef?.current ?? standaloneToggleRef.current;
  const [editing, setEditing] = useState<EditableTagTarget | null>(null);
  const [nameDraft, setNameDraft] = useState("");
  const [colorDraft, setColorDraft] = useState<VibeTagColor | null>(null);
  const [preservingTargetColor, setPreservingTargetColor] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [desktopShowAll, setDesktopShowAll] = useState(false);

  const effectiveAllowedTags = useMemo(() => resolveVibeAllowedTags(allowedTags), [allowedTags]);
  const allowedTagSet = useMemo(
    () => new Set(effectiveAllowedTags.map((tag) => tag.toLowerCase())),
    [effectiveAllowedTags],
  );

  const counts = useMemo(() => {
    const priorities = new Map<VibeItemPriority, number>();
    const types = new Map<VibeItemType, number>();
    const customTags = new Map<string, { readonly display: VibeTag; count: number }>();

    for (const item of items) {
      if (item.priority) {
        priorities.set(item.priority, (priorities.get(item.priority) ?? 0) + 1);
      }
      if (item.itemType) {
        types.set(item.itemType, (types.get(item.itemType) ?? 0) + 1);
      }
      for (const tag of item.tags ?? []) {
        const lower = tag.trim().toLowerCase();
        if (!lower) continue;
        const entry = customTags.get(lower);
        if (entry) {
          entry.count += 1;
        } else {
          customTags.set(lower, { display: tag, count: 1 });
        }
      }
    }

    const priorityEntries = VIBE_ITEM_PRIORITIES.filter((p) => (priorities.get(p) ?? 0) > 0).map(
      (p) => ({
        key: p,
        count: priorities.get(p) ?? 0,
        presentation: resolvePriorityPresentation(p, tagStyles),
      }),
    );
    const typeEntries = VIBE_ITEM_TYPES.filter((t) => (types.get(t) ?? 0) > 0).map((t) => ({
      key: t,
      count: types.get(t) ?? 0,
      presentation: resolveItemTypePresentation(t, tagStyles),
    }));
    const customEntries = [...customTags.entries()]
      .toSorted((left, right) => {
        if (right[1].count !== left[1].count) return right[1].count - left[1].count;
        return left[0].localeCompare(right[0]);
      })
      .map(([lower, entry]) => ({
        lower,
        display: entry.display,
        count: entry.count,
        presentation: resolveCustomTagPresentation(entry.display, tagStyles),
      }));

    return { priorityEntries, typeEntries, customEntries };
  }, [items, tagStyles]);

  const anyTagsPresent =
    counts.priorityEntries.length > 0 ||
    counts.typeEntries.length > 0 ||
    counts.customEntries.length > 0;
  const activeFilter = hasActiveVibeTagFilter(filter);
  const customDisplayByLower = useMemo(
    () => new Map(counts.customEntries.map((entry) => [entry.lower, entry.display])),
    [counts.customEntries],
  );
  const activeFilterChips = useMemo(() => {
    const chips: Array<{
      readonly id: string;
      readonly label: string;
      readonly badgeClassName: string;
      readonly isLegacy?: boolean;
      readonly onRemove: () => void;
    }> = [];

    for (const priority of VIBE_ITEM_PRIORITIES) {
      if (!filter.priorities.has(priority)) continue;
      const presentation = resolvePriorityPresentation(priority, tagStyles);
      chips.push({
        id: `priority:${priority}`,
        label: presentation.label,
        badgeClassName: presentation.badgeClassName,
        onRemove: () => {
          const next = new Set(filter.priorities);
          next.delete(priority);
          onChangeFilter({ ...filter, priorities: next });
        },
      });
    }

    for (const itemType of VIBE_ITEM_TYPES) {
      if (!filter.types.has(itemType)) continue;
      const presentation = resolveItemTypePresentation(itemType, tagStyles);
      chips.push({
        id: `type:${itemType}`,
        label: presentation.label,
        badgeClassName: presentation.badgeClassName,
        onRemove: () => {
          const next = new Set(filter.types);
          next.delete(itemType);
          onChangeFilter({ ...filter, types: next });
        },
      });
    }

    for (const lower of filter.tags) {
      const display = (customDisplayByLower.get(lower) ?? lower) as VibeTag;
      const presentation = resolveCustomTagPresentation(display, tagStyles);
      chips.push({
        id: `tag:${lower}`,
        label: display,
        badgeClassName: presentation.badgeClassName,
        isLegacy: !allowedTagSet.has(lower),
        onRemove: () => {
          const next = new Set(filter.tags);
          next.delete(lower);
          onChangeFilter({ ...filter, tags: next });
        },
      });
    }

    return chips;
  }, [allowedTagSet, customDisplayByLower, filter, onChangeFilter, tagStyles]);

  if (!anyTagsPresent && !activeFilter) return null;

  const togglePriority = (priority: VibeItemPriority) => {
    const next = new Set(filter.priorities);
    if (next.has(priority)) next.delete(priority);
    else next.add(priority);
    onChangeFilter({ ...filter, priorities: next });
  };

  const toggleType = (itemType: VibeItemType) => {
    const next = new Set(filter.types);
    if (next.has(itemType)) next.delete(itemType);
    else next.add(itemType);
    onChangeFilter({ ...filter, types: next });
  };

  const toggleCustomTag = (lower: string) => {
    const next = new Set(filter.tags);
    if (next.has(lower)) next.delete(lower);
    else next.add(lower);
    onChangeFilter({ ...filter, tags: next });
  };

  const openEditor = (trigger: HTMLButtonElement, target: EditableTagTarget) => {
    editTriggerRef.current = trigger;
    setEditing(target);
    setNameDraft(target.currentLabel);
    setColorDraft(target.currentColor);
    setPreservingTargetColor(null);
  };

  const handleSaveEdit = async (resetToDefault = false) => {
    if (!editing || saving || savingRef.current) return;
    const trimmedName = nameDraft.trim();
    if (!resetToDefault && trimmedName.length === 0) return;
    savingRef.current = true;
    setSaving(true);
    try {
      if (editing.kind === "tag") {
        const nextTag = (resetToDefault ? editing.originalTag : trimmedName) as VibeTag;
        const targetLower = nextTag.trim().toLowerCase();
        const targetStyleKey = `tag:${targetLower}`;
        const existingTargetColor =
          tagStyles && Object.hasOwn(tagStyles, targetStyleKey)
            ? tagStyles[targetStyleKey]?.color
            : undefined;
        const nextColor = resetToDefault
          ? null
          : preservingTargetColor === targetLower
            ? (existingTargetColor ?? null)
            : colorDraft;
        const result = await renameTag({
          environmentId,
          input: {
            projectId,
            fromTag: editing.originalTag,
            toTag: nextTag,
            color: nextColor,
          },
        });
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: "Could not update tag",
            description: failure instanceof Error ? failure.message : String(failure),
          });
          return;
        }
        // Keep active filter in sync if the renamed tag was toggled on.
        const fromLower = editing.key;
        const toLower = nextTag.trim().toLowerCase();
        if (fromLower !== toLower) {
          // The old pencil is removed when the renamed tag arrives in the snapshot.
          editTriggerRef.current = null;
          if (filter.tags.has(fromLower)) {
            const nextTags = new Set(filter.tags);
            nextTags.delete(fromLower);
            nextTags.add(toLower);
            onChangeFilter({ ...filter, tags: nextTags });
          }
        }
      } else {
        const styleKey = `${editing.kind}:${editing.key}`;
        const nextStyles: Record<string, VibeTagStyle> = { ...tagStyles };
        if (resetToDefault) {
          delete nextStyles[styleKey];
        } else {
          const defaultLabel =
            editing.kind === "priority"
              ? VIBE_PRIORITY_META[editing.key].label
              : VIBE_ITEM_TYPE_META[editing.key].label;
          const style: VibeTagStyle = {
            ...(trimmedName !== defaultLabel ? { label: trimmedName as VibeTag } : {}),
            ...(colorDraft ? { color: colorDraft } : {}),
          };
          if (style.label === undefined && style.color === undefined) {
            delete nextStyles[styleKey];
          } else {
            nextStyles[styleKey] = style;
          }
        }
        const result = await updateBoard({
          environmentId,
          input: { projectId, tagStyles: nextStyles },
        });
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: "Could not update tag style",
            description: failure instanceof Error ? failure.message : String(failure),
          });
          return;
        }
      }
      setEditing(null);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const DESKTOP_VISIBLE_CUSTOM_LIMIT = 10;
  const hiddenCustomCount = Math.max(
    0,
    counts.customEntries.filter(
      (entry, index) => index >= DESKTOP_VISIBLE_CUSTOM_LIMIT && !filter.tags.has(entry.lower),
    ).length,
  );
  const activeCount = activeVibeTagFilterCount(filter);

  const handleClearFilters = (returnFocusToToggle = false) => {
    onChangeFilter(EMPTY_VIBE_TAG_FILTER);
    if (returnFocusToToggle) {
      queueMicrotask(() => {
        resolveDesktopToggleElement()?.focus();
      });
    }
  };

  const renderPriorityPill = (entry: (typeof counts.priorityEntries)[number], inPopup: boolean) => {
    const { key, count, presentation } = entry;
    const selected = filter.priorities.has(key);
    const showEditButton = !inPopup || mobileEditTags;
    return (
      <div
        key={`priority:${key}`}
        className={cn(
          "group/pill inline-flex min-w-0 max-w-full items-center rounded-full border text-caption font-medium transition-opacity",
          presentation.badgeClassName,
          selected && "ring-2 ring-primary/60 ring-offset-1 ring-offset-background",
          activeFilter && !selected && "opacity-55 hover:opacity-95",
        )}
      >
        <button
          type="button"
          aria-pressed={selected}
          onClick={() => togglePriority(key)}
          className={cn(
            "inline-flex min-w-0 items-center gap-1.5 text-left focus-visible:outline-2 focus-visible:outline-ring",
            showEditButton ? "rounded-l-full pl-2.5 pr-1.5" : "rounded-full px-2.5",
            inPopup ? "py-1" : "py-0.5",
          )}
        >
          <span className="min-w-0 truncate" title={presentation.label}>
            {presentation.label}
          </span>
          <span className="shrink-0 rounded-full bg-background/55 px-1.5 text-micro font-semibold tabular-nums">
            {count}
          </span>
        </button>
        {showEditButton ? (
          <button
            type="button"
            aria-label={`Edit ${presentation.label} tag`}
            onClick={(event) =>
              openEditor(event.currentTarget, {
                kind: "priority",
                key,
                currentLabel: presentation.label,
                defaultLabel: VIBE_PRIORITY_META[key].label,
                currentColor: presentation.color,
              })
            }
            className={cn(
              "inline-flex shrink-0 items-center justify-center rounded-r-full pr-2 pl-0.5 transition-opacity focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring",
              inPopup
                ? "py-1 opacity-60 hover:opacity-100"
                : "py-0.5 opacity-40 group-hover/pill:opacity-95 hover:opacity-100 pointer-coarse:opacity-75",
            )}
          >
            <PencilIcon className="size-2.5" aria-hidden="true" />
          </button>
        ) : null}
      </div>
    );
  };

  const renderTypePill = (entry: (typeof counts.typeEntries)[number], inPopup: boolean) => {
    const { key, count, presentation } = entry;
    const selected = filter.types.has(key);
    const showEditButton = !inPopup || mobileEditTags;
    return (
      <div
        key={`type:${key}`}
        className={cn(
          "group/pill inline-flex min-w-0 max-w-full items-center rounded-full border text-caption font-medium transition-opacity",
          presentation.badgeClassName,
          selected && "ring-2 ring-primary/60 ring-offset-1 ring-offset-background",
          activeFilter && !selected && "opacity-55 hover:opacity-95",
        )}
      >
        <button
          type="button"
          aria-pressed={selected}
          onClick={() => toggleType(key)}
          className={cn(
            "inline-flex min-w-0 items-center gap-1.5 text-left focus-visible:outline-2 focus-visible:outline-ring",
            showEditButton ? "rounded-l-full pl-2.5 pr-1.5" : "rounded-full px-2.5",
            inPopup ? "py-1" : "py-0.5",
          )}
        >
          <span className="min-w-0 truncate" title={presentation.label}>
            {presentation.label}
          </span>
          <span className="shrink-0 rounded-full bg-background/55 px-1.5 text-micro font-semibold tabular-nums">
            {count}
          </span>
        </button>
        {showEditButton ? (
          <button
            type="button"
            aria-label={`Edit ${presentation.label} tag`}
            onClick={(event) =>
              openEditor(event.currentTarget, {
                kind: "type",
                key,
                currentLabel: presentation.label,
                defaultLabel: VIBE_ITEM_TYPE_META[key].label,
                currentColor: presentation.color,
              })
            }
            className={cn(
              "inline-flex shrink-0 items-center justify-center rounded-r-full pr-2 pl-0.5 transition-opacity focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring",
              inPopup
                ? "py-1 opacity-60 hover:opacity-100"
                : "py-0.5 opacity-40 group-hover/pill:opacity-95 hover:opacity-100 pointer-coarse:opacity-75",
            )}
          >
            <PencilIcon className="size-2.5" aria-hidden="true" />
          </button>
        ) : null}
      </div>
    );
  };

  const renderCustomTagPill = (
    entry: (typeof counts.customEntries)[number],
    index: number,
    inPopup: boolean,
  ) => {
    const { lower, display, count, presentation } = entry;
    const selected = filter.tags.has(lower);
    const isLegacy = !allowedTagSet.has(lower);
    const collapsedOnDesktop =
      !inPopup && !desktopShowAll && index >= DESKTOP_VISIBLE_CUSTOM_LIMIT && !selected;
    const showEditButton = !inPopup || mobileEditTags;
    return (
      <div
        key={`tag:${lower}`}
        className={cn(
          "group/pill inline-flex min-w-0 max-w-full items-center rounded-full border text-caption font-medium transition-opacity",
          presentation.badgeClassName,
          isLegacy && "border-dashed",
          selected && "ring-2 ring-primary/60 ring-offset-1 ring-offset-background",
          activeFilter && !selected && "opacity-55 hover:opacity-95",
          collapsedOnDesktop && "hidden",
        )}
      >
        <button
          type="button"
          aria-pressed={selected}
          onClick={() => toggleCustomTag(lower)}
          className={cn(
            "inline-flex min-w-0 items-center gap-1.5 text-left focus-visible:outline-2 focus-visible:outline-ring",
            showEditButton ? "rounded-l-full pl-2.5 pr-1.5" : "rounded-full px-2.5",
            inPopup ? "py-1" : "py-0.5",
          )}
        >
          <span
            className="min-w-0 truncate"
            title={
              isLegacy ? `${display} (legacy tag — not in this board's curated list)` : display
            }
          >
            {display}
          </span>
          <span className="shrink-0 rounded-full bg-background/55 px-1.5 text-micro font-semibold tabular-nums">
            {count}
          </span>
        </button>
        {showEditButton ? (
          <button
            type="button"
            aria-label={`Edit ${display} tag`}
            onClick={(event) =>
              openEditor(event.currentTarget, {
                kind: "tag",
                key: lower,
                originalTag: display,
                currentLabel: display,
                currentColor: presentation.color,
              })
            }
            className={cn(
              "inline-flex shrink-0 items-center justify-center rounded-r-full pr-2 pl-0.5 transition-opacity focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring",
              inPopup
                ? "py-1 opacity-60 hover:opacity-100"
                : "py-0.5 opacity-40 group-hover/pill:opacity-95 hover:opacity-100 pointer-coarse:opacity-75",
            )}
          >
            <PencilIcon className="size-2.5" aria-hidden="true" />
          </button>
        ) : null}
      </div>
    );
  };

  return (
    <>
      {/* Standalone desktop compact trigger when VibeTagFilterBar is not controlled by a parent toolbar */}
      {!isDesktopControlled && !isDesktopOpen && !activeFilter ? (
        <div className="hidden items-center justify-between gap-2 border-b border-border/70 bg-card/30 px-5 py-1.5 md:flex">
          <button
            ref={standaloneToggleRef}
            type="button"
            aria-expanded={false}
            aria-controls="vibe-board-tag-filters"
            onClick={() => setDesktopOpen(true)}
            className="inline-flex h-6.5 items-center gap-1.5 rounded-md border border-border/75 bg-background/75 px-2 text-caption font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            <TagIcon className="size-3" aria-hidden="true" />
            <span>Filter</span>
          </button>
        </div>
      ) : null}

      {/* Compact desktop active-filter summary strip when the full filter drawer is collapsed */}
      {!isDesktopOpen && activeFilter ? (
        <div
          role="group"
          aria-label="Active tag filters"
          data-slot="vibe-active-tag-filters"
          className="hidden flex-wrap items-center gap-1.5 border-b border-primary/25 bg-primary/[0.05] px-5 py-1.5 md:flex"
        >
          <span className="mr-0.5 inline-flex shrink-0 items-center gap-1 text-caption font-medium text-foreground">
            <TagIcon className="size-3 text-primary" aria-hidden="true" />
            <span>Active</span>
          </span>

          {activeFilterChips.map((chip) => (
            <button
              key={chip.id}
              type="button"
              aria-label={`Remove ${chip.label} filter`}
              onClick={() => {
                const clearingLast = activeFilterChips.length === 1;
                chip.onRemove();
                if (clearingLast) {
                  queueMicrotask(() => {
                    resolveDesktopToggleElement()?.focus();
                  });
                }
              }}
              className={cn(
                "inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-caption font-medium transition-opacity hover:opacity-85 focus-visible:outline-2 focus-visible:outline-ring",
                chip.badgeClassName,
                chip.isLegacy && "border-dashed",
              )}
            >
              <span className="min-w-0 truncate">{chip.label}</span>
              <XIcon className="size-2.5 shrink-0 opacity-75" aria-hidden="true" />
            </button>
          ))}

          <div className="ml-auto flex shrink-0 items-center gap-2 pl-2 text-caption">
            <span className="tabular-nums text-muted-foreground">
              Showing {filteredCount} of {items.length}
            </span>
            {!isDesktopControlled ? (
              <Button
                ref={standaloneToggleRef}
                type="button"
                size="xs"
                variant="outline"
                className="h-6 px-2 text-caption"
                onClick={() => setDesktopOpen(true)}
              >
                Edit filters
              </Button>
            ) : null}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="h-6 px-2 text-caption"
              onClick={() => handleClearFilters(true)}
            >
              <XIcon className="size-3" aria-hidden="true" />
              Clear
            </Button>
          </div>
        </div>
      ) : null}

      {/* Expandable desktop tag filter drawer (hidden on mobile where tags open in a dialog) */}
      {isDesktopOpen ? (
        <div
          id="vibe-board-tag-filters"
          role="group"
          aria-label="Tag filters"
          data-slot="vibe-tag-filter-drawer"
          ref={desktopFilterRef}
          tabIndex={-1}
          onKeyDown={(event) => {
            if (event.key === "Escape" && editing === null) {
              event.stopPropagation();
              setDesktopOpen(false);
              queueMicrotask(() => {
                resolveDesktopToggleElement()?.focus();
              });
            }
          }}
          className="hidden flex-wrap items-center gap-1.5 border-b border-border/70 bg-card/35 px-5 py-2 md:flex"
        >
          <span className="mr-0.5 inline-flex shrink-0 items-center gap-1 text-caption font-medium text-muted-foreground">
            <TagIcon className="size-3" aria-hidden="true" />
            <span>Filter</span>
          </span>

          {counts.priorityEntries.map((entry) => renderPriorityPill(entry, false))}
          {counts.typeEntries.map((entry) => renderTypePill(entry, false))}

          {counts.customEntries.length > 0 &&
          (counts.priorityEntries.length > 0 || counts.typeEntries.length > 0) ? (
            <span className="mx-0.5 h-4 w-px shrink-0 bg-border/70" />
          ) : null}

          {counts.customEntries.map((entry, index) => renderCustomTagPill(entry, index, false))}

          {hiddenCustomCount > 0 || desktopShowAll ? (
            <button
              type="button"
              onClick={() => setDesktopShowAll((prev) => !prev)}
              className="inline-flex shrink-0 rounded-full border border-border/70 bg-background/60 px-2 py-0.5 text-caption font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              {desktopShowAll ? "Less" : `+${hiddenCustomCount} more`}
            </button>
          ) : null}

          {onOpenManageTags ? (
            <button
              type="button"
              aria-label="Manage curated tags"
              onClick={onOpenManageTags}
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border/70 bg-background/60 px-2 py-0.5 text-caption font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <SlidersHorizontalIcon className="size-2.5" aria-hidden="true" />
              <span>Manage</span>
            </button>
          ) : null}

          <div className="ml-auto flex shrink-0 items-center gap-1.5 pl-2 text-caption">
            {activeFilter ? (
              <>
                <span className="tabular-nums text-muted-foreground">
                  Showing {filteredCount} of {items.length}
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="h-6 px-2 text-caption"
                  onClick={() => handleClearFilters(false)}
                >
                  <XIcon className="size-3" aria-hidden="true" />
                  Clear
                </Button>
              </>
            ) : null}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label="Collapse tag filters"
              className="h-6 px-1.5 text-caption text-muted-foreground hover:text-foreground"
              onClick={() => {
                setDesktopOpen(false);
                queueMicrotask(() => {
                  resolveDesktopToggleElement()?.focus();
                });
              }}
            >
              <ChevronUpIcon className="size-3.5" aria-hidden="true" />
              <span className="sr-only">Hide filters</span>
            </Button>
          </div>
        </div>
      ) : null}

      {/* Slim mobile active-filter indicator (only shown when at least one tag filter is active) */}
      {activeFilter ? (
        <div className="flex items-center justify-between gap-2 border-b border-primary/25 bg-primary/[0.06] px-3 py-1.5 text-caption md:hidden">
          <button
            type="button"
            onClick={() => onMobilePopupOpenChange?.(true)}
            className="inline-flex min-w-0 items-center gap-1.5 text-left font-medium text-foreground"
          >
            <TagIcon className="size-3 shrink-0 text-primary" />
            <span>
              {activeCount} {activeCount === 1 ? "filter" : "filters"} active · Showing{" "}
              {filteredCount} of {items.length}
            </span>
          </button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="h-6 shrink-0 px-2 text-caption"
            onClick={() => onChangeFilter(EMPTY_VIBE_TAG_FILTER)}
          >
            <XIcon className="size-3" />
            Clear
          </Button>
        </div>
      ) : null}

      {/* Mobile Tag Filter & Edit popup */}
      <Dialog
        open={Boolean(mobilePopupOpen)}
        onOpenChange={(open) => {
          if (!open) setMobileEditTags(false);
          onMobilePopupOpenChange?.(open);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 pr-8 text-base">
              <TagIcon className="size-4 shrink-0 text-muted-foreground" />
              Filter tags
            </DialogTitle>
            <DialogDescription className="text-xs">
              {mobileEditTags
                ? "Tap a pencil icon to rename a tag or change its color."
                : "Tap any priority, type, or tag to filter the board."}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-4">
            {counts.priorityEntries.length > 0 ? (
              <div className="flex flex-col gap-2">
                <div className="text-caption font-semibold uppercase tracking-wide text-muted-foreground">
                  Priority
                </div>
                <div className="flex flex-wrap gap-2">
                  {counts.priorityEntries.map((entry) => renderPriorityPill(entry, true))}
                </div>
              </div>
            ) : null}

            {counts.typeEntries.length > 0 ? (
              <div className="flex flex-col gap-2">
                <div className="text-caption font-semibold uppercase tracking-wide text-muted-foreground">
                  Type
                </div>
                <div className="flex flex-wrap gap-2">
                  {counts.typeEntries.map((entry) => renderTypePill(entry, true))}
                </div>
              </div>
            ) : null}

            {counts.customEntries.length > 0 ? (
              <div className="flex flex-col gap-2">
                <div className="text-caption font-semibold uppercase tracking-wide text-muted-foreground">
                  Tags
                </div>
                <div className="flex flex-wrap gap-2">
                  {counts.customEntries.map((entry, index) =>
                    renderCustomTagPill(entry, index, true),
                  )}
                </div>
              </div>
            ) : null}
          </DialogPanel>
          <DialogFooter className="flex-row flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {activeFilter ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => onChangeFilter(EMPTY_VIBE_TAG_FILTER)}
                >
                  <XIcon className="size-3.5" />
                  Clear ({filteredCount}/{items.length})
                </Button>
              ) : (
                <span className="text-xs tabular-nums text-muted-foreground">
                  {items.length} {items.length === 1 ? "item" : "items"}
                </span>
              )}
              <Button
                type="button"
                size="xs"
                variant={mobileEditTags ? "secondary" : "outline"}
                aria-pressed={mobileEditTags}
                onClick={() => setMobileEditTags((prev) => !prev)}
              >
                <PencilIcon className="size-3" aria-hidden="true" />
                {mobileEditTags ? "Done editing" : "Edit styles"}
              </Button>
              {onOpenManageTags ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  aria-label="Manage curated tags"
                  onClick={() => {
                    onMobilePopupOpenChange?.(false);
                    onOpenManageTags();
                  }}
                >
                  <SlidersHorizontalIcon className="size-3" aria-hidden="true" />
                  Manage tags
                </Button>
              ) : null}
            </div>
            <Button
              ref={filterDoneRef}
              type="button"
              size="sm"
              onClick={() => onMobilePopupOpenChange?.(false)}
            >
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Edit tag name & color dialog */}
      <Dialog open={editing !== null} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent
          className="sm:max-w-sm"
          finalFocus={() =>
            editTriggerRef.current?.isConnected
              ? editTriggerRef.current
              : (filterDoneRef.current ?? desktopFilterRef.current ?? true)
          }
        >
          <DialogHeader>
            <DialogTitle className="text-base">Edit tag</DialogTitle>
            <DialogDescription className="text-xs">
              {editing?.kind === "tag"
                ? "Rename this tag across every item on the board and customize its badge color."
                : "Customize the display label and badge color for this category on this board."}
            </DialogDescription>
          </DialogHeader>
          {editing ? (
            <DialogPanel className="flex flex-col gap-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/75 bg-muted/25 px-3 py-2">
                <span className="text-caption font-medium text-muted-foreground">Preview</span>
                <span
                  className={cn(
                    "max-w-full min-w-0 wrap-anywhere rounded-full border px-2.5 py-0.5 text-xs font-semibold",
                    colorDraft
                      ? VIBE_TAG_COLOR_PALETTE[colorDraft].badgeClassName
                      : VIBE_TAG_COLOR_PALETTE.slate.badgeClassName,
                  )}
                >
                  {nameDraft.trim() || editing.currentLabel}
                </span>
              </div>

              <div className="flex flex-col gap-1.5">
                <label htmlFor="vibe-edit-tag-name" className="text-xs font-medium text-foreground">
                  Name
                </label>
                <Input
                  id="vibe-edit-tag-name"
                  size="sm"
                  className={cn(VIBE_COMPACT_INPUT_CLASS, "sm:max-md:[&_input]:text-base")}
                  inputClassName={VIBE_COMPACT_INPUT_INNER_CLASS}
                  maxLength={VIBE_TAG_MAX_LENGTH}
                  autoFocus
                  value={nameDraft}
                  onChange={(event) => {
                    setNameDraft(event.target.value);
                    setPreservingTargetColor(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void handleSaveEdit(false);
                    }
                  }}
                />
              </div>

              {editing.kind === "tag" ? (
                <div className="flex flex-col gap-1.5">
                  <span className="text-caption font-medium text-muted-foreground">
                    Merge into curated tag
                  </span>
                  <div className="flex flex-wrap gap-1">
                    {effectiveAllowedTags
                      .filter((tag) => tag.toLowerCase() !== editing.key)
                      .map((tag) => {
                        const selected = nameDraft.trim().toLowerCase() === tag.toLowerCase();
                        return (
                          <button
                            key={tag}
                            type="button"
                            onClick={() => {
                              setNameDraft(tag);
                              setColorDraft(resolveCustomTagPresentation(tag, tagStyles).color);
                              setPreservingTargetColor(tag.toLowerCase());
                            }}
                            className={cn(
                              "inline-flex items-center rounded-full border px-2 py-0.5 text-caption font-medium transition-opacity",
                              resolveCustomTagPresentation(tag, tagStyles).badgeClassName,
                              selected
                                ? "ring-2 ring-primary/60 ring-offset-1 ring-offset-background"
                                : "opacity-80 hover:opacity-100",
                            )}
                          >
                            {tag}
                          </button>
                        );
                      })}
                  </div>
                </div>
              ) : null}

              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-foreground">Color</span>
                <div className="flex flex-wrap gap-2">
                  {VIBE_TAG_COLORS.map((color) => {
                    const active = colorDraft === color;
                    return (
                      <button
                        key={color}
                        type="button"
                        aria-label={VIBE_TAG_COLOR_PALETTE[color].label}
                        aria-pressed={active}
                        onClick={() => {
                          setColorDraft(color);
                          setPreservingTargetColor(null);
                        }}
                        className={cn(
                          "inline-flex size-7 shrink-0 items-center justify-center rounded-full border transition-transform hover:scale-105",
                          VIBE_TAG_COLOR_PALETTE[color].swatchClassName,
                          active
                            ? "border-foreground ring-2 ring-primary/60 ring-offset-2 ring-offset-background"
                            : "border-transparent",
                        )}
                      >
                        {active ? <CheckIcon className="size-3.5 text-white" /> : null}
                      </button>
                    );
                  })}
                </div>
              </div>
            </DialogPanel>
          ) : null}
          <DialogFooter className="flex-row flex-wrap items-center justify-between gap-2 sm:justify-between">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={saving}
              onClick={() => void handleSaveEdit(true)}
            >
              <RotateCcwIcon className="size-3.5" />
              Reset
            </Button>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={saving}
                onClick={() => setEditing(null)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={saving || nameDraft.trim().length === 0}
                onClick={() => void handleSaveEdit(false)}
              >
                {saving ? "Saving…" : "Save"}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
