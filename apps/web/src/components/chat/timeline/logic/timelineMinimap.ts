import { extractTrailingInterruptedTasksNotice } from "@t3tools/shared/interruptedTasksNotice";
import { parseEditedMessage } from "@t3tools/shared/messageEdit";
import { type ChatMessage } from "../../../../types";
import { TIMELINE_CONTENT_MAX_WIDTH, type MessagesTimelineRow } from "./timelineTypes";

export const TIMELINE_MINIMAP_ITEM_SPACING = 8;
export const TIMELINE_MINIMAP_MIN_ITEMS = 2;
/**
 * Hover room above the first tick and below the last. The ticks span the rail
 * end to end, so without it the first and last chapters each owned only the
 * half slot inside the rail, as little as 2px on a long thread, and the pointer
 * was off the rail just above or below them.
 */
export const TIMELINE_MINIMAP_EDGE_PADDING = 8;
export const TIMELINE_MINIMAP_MAX_HEIGHT_CSS = "min(240px, max(32px, calc(100dvh - 18rem)))";
export const TIMELINE_MINIMAP_PERSISTENT_GUTTER = 48;
export const TIMELINE_MINIMAP_HIT_STRIP_LEFT = 12;
export const TIMELINE_MINIMAP_HIT_STRIP_MAX_WIDTH = 40;
export const TIMELINE_MINIMAP_EXPANDED_HIT_STRIP_WIDTH = "22rem";

export function resolveTimelineMinimapHeightStyle(itemCount: number): string {
  const naturalHeight = Math.max(1, (itemCount - 1) * TIMELINE_MINIMAP_ITEM_SPACING);
  return `min(${naturalHeight}px, ${TIMELINE_MINIMAP_MAX_HEIGHT_CSS})`;
}

export function resolveTimelineMinimapTopPercent(index: number, itemCount: number): number {
  if (itemCount <= 1) {
    return 0;
  }
  return (Math.max(0, Math.min(index, itemCount - 1)) / (itemCount - 1)) * 100;
}

export function resolveTimelineMinimapIndexFromPointer(input: {
  readonly itemCount: number;
  readonly railTop: number;
  readonly railHeight: number;
  readonly pointerY: number;
}): number | null {
  if (input.itemCount <= 0 || input.railHeight <= 0) {
    return null;
  }
  if (input.itemCount === 1) {
    return 0;
  }

  const progress = Math.max(0, Math.min(1, (input.pointerY - input.railTop) / input.railHeight));
  return Math.max(0, Math.min(input.itemCount - 1, Math.round(progress * (input.itemCount - 1))));
}

export function resolveTimelineMinimapHasPersistentGutter(viewportWidth: number): boolean {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return false;
  }

  const contentWidth = Math.min(viewportWidth, TIMELINE_CONTENT_MAX_WIDTH);
  const sideGutter = Math.max(0, (viewportWidth - contentWidth) / 2);
  return sideGutter >= TIMELINE_MINIMAP_PERSISTENT_GUTTER;
}

/**
 * The minimap overlays the viewport's left edge while the content column is
 * centered, so the side gutter between them shrinks under browser zoom or a
 * narrow pane. A fixed-width hover strip would then sit on top of the message
 * text and swallow its pointer events. Cap the strip's width so it never
 * extends past the gutter into the content column; 0 disables the strip.
 */
export function resolveTimelineMinimapHitStripWidth(viewportWidth: number): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return 0;
  }

  const contentWidth = Math.min(viewportWidth, TIMELINE_CONTENT_MAX_WIDTH);
  const sideGutter = Math.max(0, (viewportWidth - contentWidth) / 2);
  return Math.max(
    0,
    Math.min(
      TIMELINE_MINIMAP_HIT_STRIP_MAX_WIDTH,
      Math.floor(sideGutter) - TIMELINE_MINIMAP_HIT_STRIP_LEFT,
    ),
  );
}

/**
 * The minimap's hit area, which never grows.
 *
 * This used to widen to {@link TIMELINE_MINIMAP_EXPANDED_HIT_STRIP_WIDTH} while
 * a preview was open, so the pointer could travel into the card and select its
 * text. The cost was severe and outweighed the benefit: the hover region became
 * a 22rem block sitting over the conversation, so it swallowed clicks meant for
 * the transcript, and `onMouseLeave` — the only thing that closes the preview —
 * could not fire until the pointer left that entire block. Moving off the tick
 * row left the card up, covering the chat, until the pointer travelled far
 * enough right to escape.
 *
 * The preview is now non-interactive instead, so leaving the strip closes it
 * immediately and nothing overlays the conversation.
 */
export function resolveTimelineMinimapInteractiveWidth(collapsedWidth: number): number {
  return collapsedWidth;
}

export interface TimelineMinimapItem {
  readonly id: string;
  readonly rowIndex: number;
  readonly userText: string | null;
  readonly assistantText: string | null;
}

// Messages are immutable and the minimap is rebuilt on every streamed update;
// each message's preview is computed once rather than once per update.
const minimapUserPreviewByMessage = new WeakMap<ChatMessage, string | null>();
const minimapAssistantPreviewByMessage = new WeakMap<ChatMessage, string | null>();

/** One minimap item per user message, previewing it and the turn's final reply. */
export function deriveTimelineMinimapItems(
  rows: ReadonlyArray<MessagesTimelineRow>,
): TimelineMinimapItem[] {
  const items: TimelineMinimapItem[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (row?.kind !== "message" || row.message.role !== "user") {
      continue;
    }
    const finalAssistantMessage = resolveFinalAssistantMessageForTurn(rows, index);
    items.push({
      id: row.id,
      rowIndex: index,
      userText: minimapUserPreview(row.message),
      assistantText:
        finalAssistantMessage === null ? null : minimapAssistantPreview(finalAssistantMessage),
    });
  }
  return items;
}

function minimapUserPreview(message: ChatMessage): string | null {
  let preview = minimapUserPreviewByMessage.get(message);
  if (preview === undefined) {
    const parsedEdit = parseEditedMessage(message);
    preview = compactMinimapPreview(
      parsedEdit !== null
        ? `Edited: ${parsedEdit.editedText}`
        : extractTrailingInterruptedTasksNotice(message.text).promptText,
    );
    minimapUserPreviewByMessage.set(message, preview);
  }
  return preview;
}

function minimapAssistantPreview(message: ChatMessage): string | null {
  let preview = minimapAssistantPreviewByMessage.get(message);
  if (preview === undefined) {
    preview = compactMinimapPreview(message.text ?? null);
    minimapAssistantPreviewByMessage.set(message, preview);
  }
  return preview;
}

function resolveFinalAssistantMessageForTurn(
  rows: ReadonlyArray<MessagesTimelineRow>,
  userRowIndex: number,
): ChatMessage | null {
  let finalAssistantMessage: ChatMessage | null = null;
  for (let index = userRowIndex + 1; index < rows.length; index += 1) {
    const row = rows[index];
    if (row?.kind !== "message") {
      continue;
    }
    if (row.message.role === "user") {
      break;
    }
    if (row.message.role === "assistant") {
      finalAssistantMessage = row.message;
    }
  }
  return finalAssistantMessage;
}

function compactMinimapPreview(text: string | null | undefined): string | null {
  const compact = text?.replace(/\s+/g, " ").trim() ?? "";
  return compact.length > 0 ? compact : null;
}
