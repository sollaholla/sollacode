import type { RightPanelSurface } from "../rightPanelStore";

export interface RightPanelCloseConfirmation {
  readonly message: string;
  readonly confirmLabel: string;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/**
 * What to ask before a person closes right-panel tabs, or null when nothing
 * they would lose is among them. One question covers the whole close, however
 * many tabs it takes: "Close all" used to ask once per side chat, so twenty
 * side chats meant twenty Archive clicks.
 *
 * Tabs that ask: a browser tab with a page open, a terminal (its process and
 * history are deleted with it), and a side chat (its conversation moves to
 * Archived). Files, diffs, the plan and artifacts reopen from their source,
 * and a blank new browser tab has nothing in it.
 *
 * This runs only for closes the person starts (the tab's X, middle-click, its
 * menu). An agent's `preview_close` and a tab expiring never come through here.
 */
export function describeRightPanelCloseConfirmation(
  surfaces: ReadonlyArray<RightPanelSurface>,
): RightPanelCloseConfirmation | null {
  let browserTabs = 0;
  let terminals = 0;
  const sideChatTitles: string[] = [];
  for (const surface of surfaces) {
    if (surface.kind === "preview" && surface.resourceId !== null) browserTabs += 1;
    if (surface.kind === "terminal") terminals += Math.max(1, surface.terminalIds.length);
    if (surface.kind === "side-chat") sideChatTitles.push(surface.title);
  }
  const sideChats = sideChatTitles.length;
  if (browserTabs === 0 && terminals === 0 && sideChats === 0) return null;

  const archiveSentence =
    sideChats === 1
      ? "It moves to Archived, where you can restore it."
      : "They move to Archived, where you can restore them.";
  if (browserTabs === 0 && terminals === 0) {
    return sideChats === 1
      ? {
          message: `Archive the side chat “${sideChatTitles[0]}”? ${archiveSentence}`,
          confirmLabel: "Archive",
        }
      : {
          message: `Archive ${sideChats} side chats? ${archiveSentence}`,
          confirmLabel: "Archive all",
        };
  }

  const only = browserTabs + terminals === 1;
  const subjects: string[] = [];
  if (browserTabs > 0) {
    subjects.push(only ? "browser tab" : plural(browserTabs, "browser tab", "browser tabs"));
  }
  if (terminals > 0) {
    subjects.push(only ? "terminal" : plural(terminals, "terminal", "terminals"));
  }
  const consequences: string[] = [];
  if (browserTabs > 0) {
    consequences.push(browserTabs === 1 ? "the open page is closed" : "the open pages are closed");
  }
  if (terminals > 0) {
    consequences.push(
      terminals === 1
        ? "its running processes and history are deleted"
        : "their running processes and history are deleted",
    );
  }
  const closeQuestion = `Close ${only ? "this " : ""}${subjects.join(" and ")}`;
  const closeConsequence = `${consequences
    .join(" and ")
    .replace(/^./, (first) => first.toUpperCase())}.`;
  if (sideChats === 0) {
    return { message: `${closeQuestion}? ${closeConsequence}`, confirmLabel: "Close" };
  }
  return {
    message: `${closeQuestion} and archive ${plural(sideChats, "side chat", "side chats")}? ${closeConsequence} The side ${sideChats === 1 ? "chat moves" : "chats move"} to Archived, where you can restore ${sideChats === 1 ? "it" : "them"}.`,
    confirmLabel: "Close",
  };
}
