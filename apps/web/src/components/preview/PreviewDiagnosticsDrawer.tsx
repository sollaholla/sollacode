"use client";

import type {
  PreviewAutomationConsoleEntry,
  PreviewAutomationNetworkEntry,
} from "@t3tools/contracts";
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  GlobeIcon,
  SearchIcon,
  SendIcon,
  TerminalIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { handleRovingTabListKeyDown } from "~/components/ui/rovingTablist";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import {
  countPreviewDiagnosticIssues,
  filterConsoleEntries,
  filterNetworkEntries,
  formatAllDiagnosticErrorsForAgent,
  formatConsoleEntryForAgent,
  formatNetworkEntryForAgent,
  isConsoleErrorLevel,
  isConsoleWarningLevel,
  type PreviewConsoleFilter,
  type PreviewNetworkFilter,
} from "./previewDiagnosticsFormat";

export type PreviewDiagnosticsTab = "console" | "network";

const MIN_DRAWER_HEIGHT_PX = 140;
const MAX_DRAWER_HEIGHT_PX = 480;
const DEFAULT_DRAWER_HEIGHT_PX = 216;
const MIN_PREVIEW_HEIGHT_PX = 120;

interface PreviewDiagnosticsDrawerProps {
  readonly pageUrl: string;
  readonly consoleEntries: ReadonlyArray<PreviewAutomationConsoleEntry>;
  readonly networkEntries: ReadonlyArray<PreviewAutomationNetworkEntry>;
  readonly onClear: () => void;
  readonly onSendToAgent: (markdown: string) => void;
  readonly onClose: () => void;
}

function formatDiagnosticTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString(undefined, {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatShortUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.pathname}${parsed.search}` || parsed.href;
  } catch {
    return rawUrl;
  }
}

export function PreviewDiagnosticsDrawer({
  pageUrl,
  consoleEntries,
  networkEntries,
  onClear,
  onSendToAgent,
  onClose,
}: PreviewDiagnosticsDrawerProps) {
  const [activeTab, setActiveTab] = useState<PreviewDiagnosticsTab>("console");
  const [consoleFilter, setConsoleFilter] = useState<PreviewConsoleFilter>("all");
  const [networkFilter, setNetworkFilter] = useState<PreviewNetworkFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [heightPx, setHeightPx] = useState(DEFAULT_DRAWER_HEIGHT_PX);
  const [resizing, setResizing] = useState(false);
  const sectionRef = useRef<HTMLElement | null>(null);
  const dragStartRef = useRef<{
    readonly y: number;
    readonly height: number;
    readonly maxHeight: number;
  } | null>(null);

  const counts = useMemo(
    () => countPreviewDiagnosticIssues(consoleEntries, networkEntries),
    [consoleEntries, networkEntries],
  );

  const filteredConsole = useMemo(
    () => filterConsoleEntries(consoleEntries, consoleFilter, searchQuery),
    [consoleEntries, consoleFilter, searchQuery],
  );

  const filteredNetwork = useMemo(
    () => filterNetworkEntries(networkEntries, networkFilter, searchQuery),
    [networkEntries, networkFilter, searchQuery],
  );

  const keyedConsole = useMemo(() => {
    const seen = new Map<string, number>();
    return filteredConsole.map((entry) => {
      const base = `${entry.timestamp}:${entry.level}:${entry.source ?? ""}:${entry.text}`;
      const count = (seen.get(base) ?? 0) + 1;
      seen.set(base, count);
      return { key: `${base}#${count}`, entry };
    });
  }, [filteredConsole]);

  const keyedNetwork = useMemo(() => {
    const seen = new Map<string, number>();
    return filteredNetwork.map((entry) => {
      const base = `${entry.timestamp}:${entry.method}:${entry.url}:${entry.status ?? "err"}`;
      const count = (seen.get(base) ?? 0) + 1;
      seen.set(base, count);
      return { key: `${base}#${count}`, entry };
    });
  }, [filteredNetwork]);

  const handleResizePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || event.isPrimary === false) return;
      event.preventDefault();
      const renderedHeight = sectionRef.current?.getBoundingClientRect().height || heightPx;
      const parentHeight = sectionRef.current?.parentElement?.getBoundingClientRect().height ?? 0;
      const containerMaxHeight =
        parentHeight > 0
          ? Math.max(MIN_DRAWER_HEIGHT_PX, Math.floor(parentHeight - MIN_PREVIEW_HEIGHT_PX))
          : MAX_DRAWER_HEIGHT_PX;
      const maxHeight = Math.min(MAX_DRAWER_HEIGHT_PX, containerMaxHeight);
      dragStartRef.current = { y: event.clientY, height: renderedHeight, maxHeight };
      setResizing(true);
    },
    [heightPx],
  );

  useEffect(() => {
    if (!resizing) return;
    const handlePointerMove = (event: PointerEvent) => {
      const start = dragStartRef.current;
      if (!start) return;
      const delta = start.y - event.clientY;
      setHeightPx(Math.min(start.maxHeight, Math.max(MIN_DRAWER_HEIGHT_PX, start.height + delta)));
    };
    const handlePointerUp = () => {
      dragStartRef.current = null;
      setResizing(false);
    };
    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerUp);
    window.addEventListener("blur", handlePointerUp);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
      window.removeEventListener("blur", handlePointerUp);
    };
  }, [resizing]);

  const handleSendAllErrors = useCallback(() => {
    const formatted = formatAllDiagnosticErrorsForAgent(consoleEntries, networkEntries, pageUrl);
    if (!formatted) return;
    onSendToAgent(formatted);
  }, [consoleEntries, networkEntries, onSendToAgent, pageUrl]);

  return (
    <>
      {resizing ? (
        <div
          aria-hidden
          className="fixed inset-0 z-[120] cursor-row-resize select-none"
          data-preview-diagnostics-drag-shield
        />
      ) : null}
      <section
        ref={sectionRef}
        aria-label="Browser console and network diagnostics"
        data-preview-diagnostics-drawer
        className="flex max-h-[65%] shrink-0 flex-col border-t border-border bg-background"
        style={{ height: heightPx }}
      >
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize diagnostics drawer"
          className="h-1.5 w-full shrink-0 cursor-row-resize border-b border-border/50 bg-transparent transition-colors hover:bg-primary/25"
          onPointerDown={handleResizePointerDown}
        />
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-border/70 bg-muted/25 px-2 py-1">
          <div className="flex items-center gap-1" role="tablist" aria-label="Diagnostics panels">
            <button
              type="button"
              role="tab"
              tabIndex={activeTab === "console" ? 0 : -1}
              aria-selected={activeTab === "console"}
              className={cn(
                "relative inline-flex min-h-6 items-center gap-1.5 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-8 pointer-coarse:after:min-w-8 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                activeTab === "console"
                  ? "bg-background text-foreground shadow-2xs ring-1 ring-border/70"
                  : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
              )}
              onKeyDown={(event) =>
                handleRovingTabListKeyDown({
                  event,
                  tabs: ["console", "network"] as const,
                  currentTab: activeTab,
                  onSelect: setActiveTab,
                })
              }
              onClick={() => setActiveTab("console")}
            >
              <TerminalIcon className="size-3" aria-hidden />
              <span>Console</span>
              <span className="tabular-nums text-[10px] text-muted-foreground">
                {consoleEntries.length}
              </span>
              {counts.consoleErrorCount > 0 ? (
                <span className="inline-flex items-center gap-0.5 rounded bg-destructive/15 px-1 text-[10px] font-semibold tabular-nums text-destructive">
                  {counts.consoleErrorCount}
                </span>
              ) : null}
            </button>
            <button
              type="button"
              role="tab"
              tabIndex={activeTab === "network" ? 0 : -1}
              aria-selected={activeTab === "network"}
              className={cn(
                "relative inline-flex min-h-6 items-center gap-1.5 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-8 pointer-coarse:after:min-w-8 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                activeTab === "network"
                  ? "bg-background text-foreground shadow-2xs ring-1 ring-border/70"
                  : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
              )}
              onKeyDown={(event) =>
                handleRovingTabListKeyDown({
                  event,
                  tabs: ["console", "network"] as const,
                  currentTab: activeTab,
                  onSelect: setActiveTab,
                })
              }
              onClick={() => setActiveTab("network")}
            >
              <GlobeIcon className="size-3" aria-hidden />
              <span>Network</span>
              <span className="tabular-nums text-[10px] text-muted-foreground">
                {networkEntries.length}
              </span>
              {counts.failedNetworkCount > 0 ? (
                <span className="inline-flex items-center gap-0.5 rounded bg-destructive/15 px-1 text-[10px] font-semibold tabular-nums text-destructive">
                  {counts.failedNetworkCount}
                </span>
              ) : null}
            </button>
          </div>

          <div className="flex min-w-0 flex-1 items-center justify-end gap-1">
            {activeTab === "console" ? (
              <div className="flex shrink-0 items-center rounded-md border border-border/60 bg-background/70 p-0.5 text-[10px]">
                {(["all", "errors", "warnings"] as const).map((option) => (
                  <button
                    key={option}
                    type="button"
                    aria-pressed={consoleFilter === option}
                    className={cn(
                      "inline-flex min-h-6 min-w-6 items-center justify-center rounded px-2 py-0.5 capitalize transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      consoleFilter === option
                        ? "bg-accent font-medium text-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                    onClick={() => setConsoleFilter(option)}
                  >
                    {option}
                  </button>
                ))}
              </div>
            ) : (
              <div className="flex shrink-0 items-center rounded-md border border-border/60 bg-background/70 p-0.5 text-[10px]">
                {(["all", "failed"] as const).map((option) => (
                  <button
                    key={option}
                    type="button"
                    aria-pressed={networkFilter === option}
                    className={cn(
                      "inline-flex min-h-6 min-w-6 items-center justify-center rounded px-2 py-0.5 capitalize transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      networkFilter === option
                        ? "bg-accent font-medium text-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                    onClick={() => setNetworkFilter(option)}
                  >
                    {option}
                  </button>
                ))}
              </div>
            )}

            <label className="relative flex min-w-20 max-w-44 flex-1 items-center">
              <SearchIcon
                className="pointer-events-none absolute left-1.5 size-3 text-muted-foreground"
                aria-hidden
              />
              <input
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder="Filter…"
                aria-label={`Filter ${activeTab} entries`}
                spellCheck={false}
                className="h-11 w-full rounded-md border border-border/70 bg-background pl-6 pr-2 text-base text-foreground placeholder:text-muted-foreground/70 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring sm:h-6 sm:text-[11px]"
              />
            </label>

            {counts.totalErrorCount > 0 ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="h-6 shrink-0 gap-1 px-2 text-[11px]"
                      onClick={handleSendAllErrors}
                    />
                  }
                >
                  <SendIcon className="size-3" aria-hidden />
                  <span>Send errors</span>
                </TooltipTrigger>
                <TooltipPopup>
                  Insert {counts.totalErrorCount} console/network error
                  {counts.totalErrorCount === 1 ? "" : "s"} into the chat composer
                </TooltipPopup>
              </Tooltip>
            ) : null}

            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label="Clear diagnostics"
                    onClick={onClear}
                  />
                }
              >
                <Trash2Icon className="size-3" />
              </TooltipTrigger>
              <TooltipPopup>Clear diagnostics</TooltipPopup>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label="Close diagnostics drawer"
                    onClick={onClose}
                  />
                }
              >
                <XIcon className="size-3" />
              </TooltipTrigger>
              <TooltipPopup>Close diagnostics</TooltipPopup>
            </Tooltip>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-auto font-mono text-[11px]">
          {activeTab === "console" ? (
            filteredConsole.length === 0 ? (
              <div className="flex h-full items-center justify-center px-4 text-center font-sans text-xs text-muted-foreground">
                {consoleEntries.length === 0
                  ? "No console messages captured yet for this tab."
                  : "No console messages match the current filter."}
              </div>
            ) : (
              <ul className="divide-y divide-border/50">
                {keyedConsole.map(({ key, entry }) => {
                  const isError = isConsoleErrorLevel(entry.level);
                  const isWarn = isConsoleWarningLevel(entry.level);
                  return (
                    <li
                      key={key}
                      className={cn(
                        "group flex items-start gap-2 px-2.5 py-1",
                        isError && "bg-destructive/6 text-destructive",
                        isWarn && "bg-amber-500/8 text-amber-700 dark:text-amber-300",
                      )}
                    >
                      <span className="mt-0.5 shrink-0">
                        {isError ? (
                          <AlertCircleIcon className="size-3 text-destructive" aria-hidden />
                        ) : isWarn ? (
                          <AlertTriangleIcon
                            className="size-3 text-amber-700 dark:text-amber-400"
                            aria-hidden
                          />
                        ) : (
                          <span className="inline-block size-3 text-center text-[10px] text-muted-foreground">
                            ›
                          </span>
                        )}
                      </span>
                      <span className="shrink-0 tabular-nums text-[10px] text-muted-foreground">
                        {formatDiagnosticTime(entry.timestamp)}
                      </span>
                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words select-text leading-4">
                        {entry.text}
                        {entry.source && entry.source !== "console" ? (
                          <span className="ml-1.5 text-[10px] text-muted-foreground">
                            {entry.source}
                          </span>
                        ) : null}
                      </span>
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              aria-label="Send console entry to agent"
                              className="size-6 shrink-0 opacity-70 transition-opacity hover:opacity-100"
                              onClick={() =>
                                onSendToAgent(formatConsoleEntryForAgent(entry, pageUrl))
                              }
                            />
                          }
                        >
                          <SendIcon className="size-3" />
                        </TooltipTrigger>
                        <TooltipPopup>Send to agent</TooltipPopup>
                      </Tooltip>
                    </li>
                  );
                })}
              </ul>
            )
          ) : filteredNetwork.length === 0 ? (
            <div className="flex h-full items-center justify-center px-4 text-center font-sans text-xs text-muted-foreground">
              {networkEntries.length === 0
                ? "No network requests captured yet for this tab."
                : "No network requests match the current filter."}
            </div>
          ) : (
            <ul className="divide-y divide-border/50">
              {keyedNetwork.map(({ key, entry }) => (
                <li
                  key={key}
                  className={cn(
                    "group flex items-center gap-2 px-2.5 py-1",
                    entry.failed && "bg-destructive/6",
                  )}
                >
                  <span
                    className={cn(
                      "w-10 shrink-0 rounded px-1 py-0.5 text-center text-[10px] font-semibold tabular-nums",
                      entry.failed
                        ? "bg-destructive/15 text-destructive"
                        : "bg-muted text-muted-foreground",
                    )}
                  >
                    {entry.status !== null ? entry.status : "ERR"}
                  </span>
                  <span className="w-11 shrink-0 text-[10px] font-semibold uppercase text-muted-foreground">
                    {entry.method}
                  </span>
                  <span
                    className={cn(
                      "min-w-0 flex-1 truncate select-text",
                      entry.failed ? "text-destructive" : "text-foreground/90",
                    )}
                    title={entry.url}
                  >
                    {formatShortUrl(entry.url)}
                    {entry.errorText ? (
                      <span className="ml-1.5 text-[10px] text-destructive-foreground">
                        ({entry.errorText})
                      </span>
                    ) : null}
                  </span>
                  <span className="shrink-0 tabular-nums text-[10px] text-muted-foreground">
                    {formatDiagnosticTime(entry.timestamp)}
                  </span>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label="Send network request to agent"
                          className="size-6 shrink-0 opacity-70 transition-opacity hover:opacity-100"
                          onClick={() => onSendToAgent(formatNetworkEntryForAgent(entry, pageUrl))}
                        />
                      }
                    >
                      <SendIcon className="size-3" />
                    </TooltipTrigger>
                    <TooltipPopup>Send to agent</TooltipPopup>
                  </Tooltip>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    </>
  );
}
