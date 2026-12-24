import type { ComposerResourceMentionItem } from "@t3tools/shared/composerReferenceSearch";
import { ComposerTabThumbnail } from "./ComposerTabThumbnail";
import {
  type EnvironmentId,
  type ProjectEntry,
  type ProviderDriverKind,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts";
import type { SollaFeatureMentionItem } from "@t3tools/shared/sollaFeatureMentions";
import type { SollaToolMentionItem } from "@t3tools/shared/sollaToolMentions";
import type { ComposerReference } from "@t3tools/shared/composerReferences";
import {
  BotIcon,
  FolderIcon,
  MessageCircleIcon,
  ServerIcon,
  WrenchIcon,
  SparklesIcon,
  BoxIcon,
  GlobeIcon,
} from "lucide-react";
import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
} from "react";

import { type ComposerSlashCommand, type ComposerTriggerKind } from "../../composer-logic";
import { formatProviderSkillInstallSource } from "~/providerSkillPresentation";
import { cn } from "~/lib/utils";
import { SECTION_LABEL_CLASS } from "~/lib/typeScale";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import {
  Command,
  CommandGroup,
  CommandGroupLabel,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "../ui/command";
import { PierreEntryIcon } from "./PierreEntryIcon";

export type ComposerCommandItem =
  | SollaFeatureMentionItem
  | SollaToolMentionItem
  | ComposerResourceMentionItem
  | {
      id: string;
      type: "path";
      path: string;
      pathKind: ProjectEntry["kind"];
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "slash-command";
      command: ComposerSlashCommand;
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "provider-slash-command";
      provider: ProviderDriverKind;
      command: ServerProviderSlashCommand;
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "skill";
      provider: ProviderDriverKind;
      skill: ServerProviderSkill;
      label: string;
      description: string;
    }
  | {
      id: string;
      /** A Solla chat, project, or environment, inserted as `[Title](solla://…)`. */
      type: "chat" | "project" | "environment";
      reference: ComposerReference;
      label: string;
      description: string;
    };

type ComposerCommandGroup = {
  id: string;
  label: string | null;
  items: ComposerCommandItem[];
};

function SkillGlyph(props: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={props.className}
      aria-hidden="true"
    >
      <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
      <path d="m3.3 7 8.7 5 8.7-5" />
      <path d="M12 22V12" />
    </svg>
  );
}

function groupCommandItems(
  items: ComposerCommandItem[],
  triggerKind: ComposerTriggerKind | null,
  groupSlashCommandSections: boolean,
): ComposerCommandGroup[] {
  if (triggerKind === "skill") {
    return items.length > 0 ? [{ id: "skills", label: "Skills", items }] : [];
  }
  if (triggerKind === "path") {
    return groupMentionItems(items);
  }
  if (triggerKind !== "slash-command" || !groupSlashCommandSections) {
    return [{ id: "default", label: null, items }];
  }

  const builtInItems = items.filter((item) => item.type === "slash-command");
  const providerItems = items.filter((item) => item.type === "provider-slash-command");

  const groups: ComposerCommandGroup[] = [];
  if (builtInItems.length > 0) {
    groups.push({ id: "built-in", label: "Built-in", items: builtInItems });
  }
  if (providerItems.length > 0) {
    groups.push({ id: "provider", label: "Provider", items: providerItems });
  }
  return groups;
}

const MENTION_GROUP_LABELS = {
  chat: "Chats",
  project: "Projects",
  environment: "Environments",
  path: "Files",
  "solla-tool": "Solla tools",
  "solla-feature": "Solla features",
  artifact: "Artifacts",
  tab: "Browser tabs",
} as const;

/**
 * The `@` menu, split into runs of chats, projects, environments, files, and tools in
 * the order the items arrive, so arrow keys walk the list exactly as it is
 * drawn. Files on their own keep the unlabelled look the menu always had.
 */
function groupMentionItems(items: ComposerCommandItem[]): ComposerCommandGroup[] {
  const groups: ComposerCommandGroup[] = [];
  for (const item of items) {
    const kind =
      item.type === "chat" ||
      item.type === "project" ||
      item.type === "environment" ||
      item.type === "solla-tool" ||
      item.type === "solla-feature" ||
      item.type === "artifact" ||
      item.type === "tab"
        ? item.type
        : "path";
    const last = groups[groups.length - 1];
    if (last?.id === kind) {
      last.items.push(item);
    } else {
      groups.push({ id: kind, label: MENTION_GROUP_LABELS[kind], items: [item] });
    }
  }
  if (groups.length === 1 && groups[0]?.id === "path") {
    return [{ id: "default", label: null, items }];
  }
  return groups;
}

const TAB_PREVIEW_WIDTH = 360;
const TAB_PREVIEW_HEIGHT = 220;
const TAB_PREVIEW_MARGIN = 12;

function tabPreviewOffset(pointer: number, viewport: number, size: number): number {
  const offset =
    pointer + TAB_PREVIEW_MARGIN + size <= viewport - TAB_PREVIEW_MARGIN
      ? pointer + TAB_PREVIEW_MARGIN
      : pointer - TAB_PREVIEW_MARGIN - size;
  return Math.max(TAB_PREVIEW_MARGIN, offset);
}

export const ComposerCommandMenu = memo(function ComposerCommandMenu(props: {
  items: ComposerCommandItem[];
  environmentId?: EnvironmentId;
  resolvedTheme: "light" | "dark";
  isLoading: boolean;
  triggerKind: ComposerTriggerKind | null;
  groupSlashCommandSections?: boolean;
  emptyStateText?: string;
  activeItemId: string | null;
  onHighlightedItemChange: (itemId: string | null) => void;
  onSelect: (item: ComposerCommandItem) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const groups = useMemo(
    () =>
      groupCommandItems(props.items, props.triggerKind, props.groupSlashCommandSections ?? true),
    [props.groupSlashCommandSections, props.items, props.triggerKind],
  );

  useLayoutEffect(() => {
    if (!props.activeItemId || !listRef.current) return;
    const el = listRef.current.querySelector<HTMLElement>(
      `[data-composer-item-id="${CSS.escape(props.activeItemId)}"]`,
    );
    el?.scrollIntoView({ block: "nearest" });
  }, [props.activeItemId]);

  const canHoverPreview = useMediaQuery("(hover: hover) and (pointer: fine)");
  const [hoveredTabId, setHoveredTabId] = useState<string | null>(null);
  const previewPositionRef = useRef<HTMLDivElement>(null);
  const onItemPointerMove = useCallback(
    (item: ComposerCommandItem, event: PointerEvent<HTMLElement>) => {
      if (event.pointerType !== "mouse" || item.type !== "tab" || !item.reference.threadId) {
        setHoveredTabId(null);
        return;
      }
      const element = previewPositionRef.current;
      if (!element) return;
      const width = Math.min(TAB_PREVIEW_WIDTH, window.innerWidth - TAB_PREVIEW_MARGIN * 2);
      const height = Math.min(TAB_PREVIEW_HEIGHT, window.innerHeight - TAB_PREVIEW_MARGIN * 2);
      element.style.left = `${tabPreviewOffset(event.clientX, window.innerWidth, width)}px`;
      element.style.top = `${tabPreviewOffset(event.clientY, window.innerHeight, height)}px`;
      setHoveredTabId(item.id);
    },
    [],
  );
  const hoveredTab = canHoverPreview
    ? props.items.find((item) => item.type === "tab" && item.id === hoveredTabId)
    : undefined;
  return (
    <Command
      autoHighlight={false}
      mode="none"
      onItemHighlighted={(highlightedValue) => {
        props.onHighlightedItemChange(
          typeof highlightedValue === "string" ? highlightedValue : null,
        );
      }}
    >
      <div
        ref={listRef}
        onPointerLeave={() => setHoveredTabId(null)}
        className="dropdown-glass relative w-full overflow-hidden rounded-[20px] **:data-[slot=scroll-area-scrollbar]:data-[orientation=vertical]:my-4"
      >
        {props.items.length > 0 ? (
          <CommandList className="max-h-72 not-empty:py-3">
            {groups.map((group, groupIndex) => (
              <div key={group.id}>
                {groupIndex > 0 ? <CommandSeparator className="my-0.5" /> : null}
                <CommandGroup>
                  {group.label ? (
                    <CommandGroupLabel
                      className={cn(SECTION_LABEL_CLASS, "px-3 pt-2 pb-1 text-muted-foreground")}
                    >
                      {group.label}
                    </CommandGroupLabel>
                  ) : null}
                  {group.items.map((item) => (
                    <ComposerCommandMenuItem
                      key={item.id}
                      item={item}
                      resolvedTheme={props.resolvedTheme}
                      isActive={props.activeItemId === item.id}
                      onHighlight={props.onHighlightedItemChange}
                      onPointerMove={canHoverPreview ? onItemPointerMove : undefined}
                      onSelect={props.onSelect}
                    />
                  ))}
                </CommandGroup>
              </div>
            ))}
          </CommandList>
        ) : (
          <div className="px-5 py-3.5">
            {props.triggerKind === "skill" ? (
              <CommandGroup>
                <CommandGroupLabel
                  className={cn(SECTION_LABEL_CLASS, "px-0 pt-0 pb-1 text-muted-foreground")}
                >
                  Skills
                </CommandGroupLabel>
                <p className="text-muted-foreground/70 text-xs">
                  {props.isLoading
                    ? "Searching workspace skills..."
                    : (props.emptyStateText ??
                      "No skills found. Try / to browse provider commands.")}
                </p>
              </CommandGroup>
            ) : (
              <p className="text-muted-foreground/70 text-xs">
                {props.isLoading
                  ? "Searching workspace files..."
                  : (props.emptyStateText ??
                    (props.triggerKind === "path"
                      ? "No matching tools, artifacts, tabs, chats, projects, environments or files."
                      : "No matching command."))}
              </p>
            )}
          </div>
        )}
      </div>
      {canHoverPreview && props.environmentId ? (
        <div
          ref={previewPositionRef}
          className="pointer-events-none fixed z-10 max-h-[calc(100dvh-24px)] max-w-[calc(100vw-24px)]"
          style={{ width: TAB_PREVIEW_WIDTH, height: TAB_PREVIEW_HEIGHT }}
          hidden={hoveredTab?.type !== "tab"}
        >
          {hoveredTab?.type === "tab" && hoveredTab.reference.threadId ? (
            <ComposerTabThumbnail
              key={`${props.environmentId}:${hoveredTab.reference.threadId}:${hoveredTab.id}`}
              environmentId={props.environmentId}
              threadId={hoveredTab.reference.threadId}
              tabId={hoveredTab.reference.id}
            />
          ) : null}
        </div>
      ) : null}
    </Command>
  );
});

const ComposerCommandMenuItem = memo(function ComposerCommandMenuItem(props: {
  item: ComposerCommandItem;
  resolvedTheme: "light" | "dark";
  isActive: boolean;
  onHighlight: (itemId: string | null) => void;
  onPointerMove?:
    | ((item: ComposerCommandItem, event: PointerEvent<HTMLElement>) => void)
    | undefined;
  onSelect: (item: ComposerCommandItem) => void;
}) {
  const skillSourceLabel =
    props.item.type === "skill" ? formatProviderSkillInstallSource(props.item.skill) : null;
  const isReference =
    props.item.type === "chat" ||
    props.item.type === "project" ||
    props.item.type === "environment" ||
    props.item.type === "solla-tool" ||
    props.item.type === "solla-feature" ||
    props.item.type === "artifact" ||
    props.item.type === "tab";

  return (
    <CommandItem
      value={props.item.id}
      data-composer-item-id={props.item.id}
      className={cn(
        "cursor-pointer select-none gap-2 hover:bg-transparent hover:text-inherit data-highlighted:bg-transparent data-highlighted:text-inherit",
        props.isActive && "bg-accent! text-accent-foreground!",
      )}
      onPointerMove={(event) => props.onPointerMove?.(props.item, event)}
      onMouseMove={() => {
        if (!props.isActive) props.onHighlight(props.item.id);
      }}
      onMouseDown={(event) => {
        event.preventDefault();
      }}
      onClick={() => {
        props.onSelect(props.item);
      }}
    >
      {props.item.type === "path" ? (
        <PierreEntryIcon
          pathValue={props.item.path}
          kind={props.item.pathKind}
          theme={props.resolvedTheme}
        />
      ) : null}
      {props.item.type === "slash-command" ? (
        <BotIcon className="size-4 shrink-0 text-muted-foreground/80" />
      ) : null}
      {props.item.type === "provider-slash-command" ? (
        <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground/80">
          <SkillGlyph className="size-3.5" />
        </span>
      ) : null}
      {props.item.type === "skill" ? (
        <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground/80">
          <SkillGlyph className="size-3.5" />
        </span>
      ) : null}
      {props.item.type === "solla-feature" ? (
        <SparklesIcon className="size-4 shrink-0 text-muted-foreground/80" aria-hidden />
      ) : null}
      {props.item.type === "solla-tool" ? (
        <WrenchIcon className="size-4 shrink-0 text-muted-foreground/80" aria-hidden />
      ) : null}
      {props.item.type === "chat" ? (
        <MessageCircleIcon className="size-4 shrink-0 text-muted-foreground/80" aria-hidden />
      ) : null}
      {props.item.type === "project" ? (
        <FolderIcon className="size-4 shrink-0 text-muted-foreground/80" aria-hidden />
      ) : null}
      {props.item.type === "artifact" ? (
        <BoxIcon className="size-4 shrink-0 text-muted-foreground/80" aria-hidden />
      ) : null}
      {props.item.type === "tab" ? (
        <GlobeIcon className="size-4 shrink-0 text-muted-foreground/80" aria-hidden />
      ) : null}
      {props.item.type === "environment" ? (
        <ServerIcon className="size-4 shrink-0 text-muted-foreground/80" aria-hidden />
      ) : null}
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <span
          className={isReference ? "min-w-0 max-w-[70%] shrink truncate" : "shrink-0"}
          title={isReference ? props.item.label : undefined}
        >
          {props.item.label}
        </span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground/70 text-xs">
          {props.item.type === "solla-tool" ? (
            <>
              Reference the <code>{props.item.referenceName}</code> tool to your agent
            </>
          ) : (
            props.item.description
          )}
        </span>
      </span>
      {skillSourceLabel ? (
        <span className="shrink-0 pl-2 text-muted-foreground/70 text-xs">{skillSourceLabel}</span>
      ) : null}
    </CommandItem>
  );
});
