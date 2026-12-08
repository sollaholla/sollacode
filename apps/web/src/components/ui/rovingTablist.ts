import type { KeyboardEvent as ReactKeyboardEvent } from "react";

/**
 * WAI-ARIA APG roving keyboard handler for custom `role="tablist"` controls.
 * Supports horizontal (`ArrowLeft`/`ArrowRight`) or vertical
 * (`ArrowUp`/`ArrowDown`) navigation plus `Home` and `End`, keeping keyboard
 * focus on the newly activated `[role="tab"]` element.
 */
export function handleRovingTabListKeyDown<T extends string>(options: {
  readonly event: ReactKeyboardEvent<HTMLElement>;
  readonly tabs: readonly T[];
  readonly currentTab: T;
  readonly orientation?: "horizontal" | "vertical";
  readonly onSelect: (nextTab: T) => void;
}): void {
  const { event, tabs, currentTab, onSelect } = options;
  if (tabs.length === 0) return;

  const orientation = options.orientation ?? "horizontal";
  const prevKey = orientation === "vertical" ? "ArrowUp" : "ArrowLeft";
  const nextKey = orientation === "vertical" ? "ArrowDown" : "ArrowRight";
  const currentIndex = Math.max(0, tabs.indexOf(currentTab));

  let nextIndex: number | null = null;
  if (event.key === nextKey) {
    nextIndex = (currentIndex + 1) % tabs.length;
  } else if (event.key === prevKey) {
    nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
  } else if (event.key === "Home") {
    nextIndex = 0;
  } else if (event.key === "End") {
    nextIndex = tabs.length - 1;
  }
  if (nextIndex === null) return;

  const nextTab = tabs[nextIndex];
  if (nextTab === undefined) return;

  event.preventDefault();
  if (nextTab !== currentTab) {
    onSelect(nextTab);
  }

  const tablist = event.currentTarget.closest<HTMLElement>('[role="tablist"]');
  const tabElements = tablist?.querySelectorAll<HTMLElement>('[role="tab"]');
  tabElements?.[nextIndex]?.focus();
}
