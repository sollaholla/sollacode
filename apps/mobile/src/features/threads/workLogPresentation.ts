import type { SollaToolIcon } from "@t3tools/shared/sollaToolCall";
import * as Haptics from "expo-haptics";
import { LayoutAnimation } from "react-native";

import type { AppSymbolName } from "../../components/AppSymbol";
import type { ThreadFeedActivity } from "../../lib/threadActivity";

const WORK_LOG_LAYOUT_ANIMATION = {
  duration: 180,
  create: {
    type: LayoutAnimation.Types.easeInEaseOut,
    property: LayoutAnimation.Properties.opacity,
  },
  update: { type: LayoutAnimation.Types.easeInEaseOut },
  delete: {
    type: LayoutAnimation.Types.easeInEaseOut,
    property: LayoutAnimation.Properties.opacity,
  },
} as const;

export function triggerDisclosureFeedback() {
  LayoutAnimation.configureNext(WORK_LOG_LAYOUT_ANIMATION);
  void Haptics.selectionAsync();
}

function stripShellWrapper(value: string): string {
  const trimmed = value.trim();
  const match = trimmed.match(/^\/bin\/zsh -lc ['"]?([\s\S]*?)['"]?$/);
  return (match?.[1] ?? trimmed).trim();
}

export function compactActivityDetail(detail: string | null): string | null {
  if (!detail) {
    return null;
  }

  const cleaned = stripShellWrapper(detail).replace(/\s+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : null;
}

export function workRowSymbolName(icon: ThreadFeedActivity["icon"]): AppSymbolName {
  switch (icon) {
    case "agent":
      return { ios: "sparkles", android: "auto_awesome" };
    case "alert":
      return { ios: "exclamationmark.triangle", android: "error" };
    case "check":
      return { ios: "checkmark", android: "check" };
    case "command":
      return { ios: "terminal", android: "terminal" };
    case "edit":
      return { ios: "square.and.pencil", android: "edit" };
    case "eye":
      return { ios: "eye", android: "visibility" };
    case "globe":
      return { ios: "globe", android: "public" };
    case "hammer":
      return { ios: "hammer", android: "construction" };
    case "message":
      return { ios: "bubble.left", android: "chat_bubble" };
    case "mouse":
      return { ios: "computermouse", android: "mouse" };
    case "warning":
      return { ios: "xmark", android: "close" };
    case "wrench":
      return { ios: "wrench", android: "build" };
    case "zap":
      return { ios: "bolt", android: "bolt" };
  }
}

export const SOLLA_TOOL_SYMBOLS: Readonly<Record<SollaToolIcon, AppSymbolName>> = {
  approval: { ios: "checkmark.shield", android: "verified_user" },
  artifact: { ios: "shippingbox", android: "inventory_2" },
  bell: { ios: "bell", android: "notifications" },
  blocker: { ios: "exclamationmark.octagon", android: "report" },
  "blocker-resolved": { ios: "checkmark.circle", android: "check_circle" },
  bot: { ios: "cpu", android: "smart_toy" },
  browser: { ios: "globe", android: "public" },
  camera: { ios: "camera", android: "photo_camera" },
  chat: { ios: "bubble.left", android: "chat_bubble" },
  "chat-new": { ios: "plus.bubble", android: "add_comment" },
  "chat-read": { ios: "text.book.closed", android: "menu_book" },
  chats: { ios: "bubble.left.and.bubble.right", android: "forum" },
  code: { ios: "chevron.left.forwardslash.chevron.right", android: "code" },
  contact: { ios: "person.crop.rectangle", android: "contact_page" },
  decide: { ios: "scalemass", android: "balance" },
  delegate: { ios: "person.2", android: "group" },
  history: { ios: "clock.arrow.circlepath", android: "history" },
  key: { ios: "key", android: "key" },
  keyboard: { ios: "keyboard", android: "keyboard" },
  model: { ios: "cpu", android: "memory" },
  phone: { ios: "phone", android: "call" },
  pointer: { ios: "cursorarrow.click", android: "ads_click" },
  record: { ios: "video", android: "videocam" },
  reply: { ios: "arrowshape.turn.up.left", android: "reply" },
  rocket: { ios: "paperplane", android: "rocket_launch" },
  search: { ios: "magnifyingglass", android: "search" },
  send: { ios: "paperplane", android: "send" },
  "side-chat": { ios: "arrow.triangle.branch", android: "call_split" },
  stop: { ios: "stop.circle", android: "stop_circle" },
  task: { ios: "calendar.badge.clock", android: "event" },
  terminal: { ios: "terminal", android: "terminal" },
  "text-message": { ios: "message", android: "sms" },
  update: { ios: "arrow.triangle.2.circlepath", android: "sync" },
  upload: { ios: "square.and.arrow.up", android: "upload" },
  usage: { ios: "gauge", android: "speed" },
  wait: { ios: "hourglass", android: "hourglass_empty" },
  wrench: { ios: "wrench", android: "build" },
};

// Entering fades only for rows created moments ago: rows remount whenever the
// list scrolls them back into view, and old rows must not replay an entrance.
const FRESH_ROW_WINDOW_MS = 3_000;

export function isFreshRow(createdAt: string): boolean {
  const timestamp = Date.parse(createdAt);
  return Number.isFinite(timestamp) && Date.now() - timestamp < FRESH_ROW_WINDOW_MS;
}
