import {
  extractVisibleSearchableAssistantText,
  extractVisibleSearchableUserEnvelope,
  projectMarkdownToSearchText,
  type ChatSearchableRow,
} from "@t3tools/client-runtime/state/chat-local-search";
import type { TurnId } from "@t3tools/contracts";
import { parseEditedMessage } from "@t3tools/shared/messageEdit";

import type { ThreadFeedEntry } from "../../lib/threadActivity";

function extractMobileSearchableMessageText(
  entry: Extract<ThreadFeedEntry, { type: "message" }>,
): string {
  if (entry.settingsUpdate) {
    return entry.settingsUpdate.description.trim();
  }
  const { message } = entry;
  if (message.role === "assistant") {
    return extractVisibleSearchableAssistantText({
      text: message.text,
      streaming: message.streaming,
    }).trim();
  }
  if (message.role === "user") {
    const parsedEdit = parseEditedMessage(message);
    if (parsedEdit !== null) {
      return parsedEdit.editedText.trim();
    }
    return extractVisibleSearchableUserEnvelope({
      text: message.text,
      senderThreadId: message.senderThreadId,
      senderThreadTitle: message.senderThreadTitle,
      hasImageAttachments: (message.attachments ?? []).some((att) => att.type === "image"),
    }).trim();
  }
  return message.text.trim();
}

/**
 * Builds searchable chat rows directly from `presentedFeed` (the exact array
 * rendered by `KeyboardAwareLegendList`), so every match's `rowIndex` maps
 * 1-to-1 to a valid visible list index without jumping out of bounds when turns
 * or work groups are folded.
 */
export function buildMobileSearchableRows(
  presentedFeed: ReadonlyArray<ThreadFeedEntry>,
): ChatSearchableRow[] {
  const rows: ChatSearchableRow[] = [];
  for (let rowIndex = 0; rowIndex < presentedFeed.length; rowIndex += 1) {
    const entry = presentedFeed[rowIndex]!;
    if (entry.type === "message") {
      const rawText = extractMobileSearchableMessageText(entry);
      if (rawText.length > 0) {
        rows.push({
          rowIndex,
          rowId: entry.id,
          kind: "message",
          rawText,
          renderedText: projectMarkdownToSearchText(rawText),
        });
      }
      continue;
    }
    if (entry.type === "thought") {
      const rawText = entry.text.trim();
      if (rawText.length > 0) {
        rows.push({
          rowIndex,
          rowId: entry.id,
          kind: "thought",
          rawText,
          renderedText: projectMarkdownToSearchText(rawText),
        });
      }
      continue;
    }
    if (entry.type === "activity-group") {
      const parts: string[] = [];
      for (const act of entry.activities) {
        if (act.summary) parts.push(act.summary);
        if (act.detail) parts.push(act.detail);
      }
      const rawText = parts.join("\n").trim();
      if (rawText.length > 0) {
        rows.push({
          rowIndex,
          rowId: entry.id,
          kind: "work",
          rawText,
          renderedText: rawText,
        });
      }
    }
  }
  return rows;
}

/** Collects turn IDs currently collapsed inside `turn-fold` rows in `presentedFeed`. */
export function collectCollapsedFoldTurnIds(
  presentedFeed: ReadonlyArray<ThreadFeedEntry>,
): ReadonlyArray<TurnId> {
  const turnIds: TurnId[] = [];
  for (const entry of presentedFeed) {
    if (entry.type === "turn-fold" && !entry.expanded) {
      for (const turnId of entry.turnIds) {
        turnIds.push(turnId);
      }
    }
  }
  return turnIds;
}

/** Collects work group IDs currently collapsed inside `work-toggle` rows in `presentedFeed`. */
export function collectCollapsedWorkGroupIds(
  presentedFeed: ReadonlyArray<ThreadFeedEntry>,
): ReadonlyArray<string> {
  const groupIds: string[] = [];
  for (const entry of presentedFeed) {
    if (entry.type === "work-toggle" && !entry.expanded) {
      groupIds.push(entry.groupId);
    }
  }
  return groupIds;
}
