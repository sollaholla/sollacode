import type { EnvironmentId } from "@t3tools/contracts";
import { Hash, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { PierreEntryIcon } from "~/components/chat/PierreEntryIcon";
import { useProjectFilePickerQuery } from "~/components/files/projectFilesQueryState";
import { cn } from "~/lib/utils";

import type { CodeDocumentSymbol } from "./codeSymbols";

export type CodeQuickOpenMode = "files" | "symbols" | "line";

interface CodeQuickOpenDialogProps {
  readonly mode: CodeQuickOpenMode | null;
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly theme: "light" | "dark";
  readonly compactMobile?: boolean;
  readonly symbols: ReadonlyArray<CodeDocumentSymbol>;
  readonly totalLines: number;
  readonly onClose: () => void;
  readonly onSelectFile: (relativePath: string) => void;
  readonly onJumpToLine: (line: number) => void;
}

export function CodeQuickOpenDialog(props: CodeQuickOpenDialogProps) {
  if (props.mode === null) return null;
  if (props.mode === "files") {
    return (
      <CodeQuickOpenFilesModal
        environmentId={props.environmentId}
        cwd={props.cwd}
        theme={props.theme}
        compactMobile={props.compactMobile === true}
        onClose={props.onClose}
        onSelectFile={props.onSelectFile}
      />
    );
  }
  return (
    <CodeQuickOpenLocalModal
      mode={props.mode}
      compactMobile={props.compactMobile === true}
      symbols={props.symbols}
      totalLines={props.totalLines}
      onClose={props.onClose}
      onJumpToLine={props.onJumpToLine}
    />
  );
}

function CodeQuickOpenFilesModal({
  environmentId,
  cwd,
  theme,
  compactMobile,
  onClose,
  onSelectFile,
}: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly theme: "light" | "dark";
  readonly compactMobile: boolean;
  readonly onClose: () => void;
  readonly onSelectFile: (relativePath: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  const fileSearch = useProjectFilePickerQuery(environmentId, cwd, query.trim(), 40);
  const itemCount = fileSearch.entries.length;
  const clampedIndex = Math.min(activeIndex, Math.max(0, itemCount - 1));

  const submitCurrent = () => {
    const target = fileSearch.entries[clampedIndex];
    if (target) {
      onSelectFile(target.path);
      onClose();
    }
  };

  return (
    <>
      <div
        aria-hidden
        className="absolute inset-0 z-40 bg-black/25"
        onMouseDown={(event) => {
          event.preventDefault();
          onClose();
        }}
        onClick={onClose}
      />
      <div
        className={cn(
          "absolute inset-x-0 z-50 mx-auto rounded-xl border border-border bg-popover shadow-2xl",
          compactMobile ? "top-2.5 w-[calc(100%-16px)] max-w-[460px]" : "top-10 w-[min(92%,460px)]",
        )}
        data-code-quick-open="files"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
            return;
          }
          if (event.key === "ArrowDown" && itemCount > 0) {
            event.preventDefault();
            setActiveIndex((prev) => (prev + 1) % itemCount);
            return;
          }
          if (event.key === "ArrowUp" && itemCount > 0) {
            event.preventDefault();
            setActiveIndex((prev) => (prev - 1 + itemCount) % itemCount);
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            submitCurrent();
          }
        }}
      >
        <div
          className={cn(
            "flex items-center gap-2 border-b border-border px-3",
            compactMobile ? "py-2.5" : "py-2",
          )}
        >
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            placeholder="Go to file…"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            className={cn(
              "min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground",
              compactMobile ? "text-base" : "text-xs",
            )}
          />
          {compactMobile ? (
            <button
              type="button"
              onClick={onClose}
              className="shrink-0 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              Cancel
            </button>
          ) : (
            <span className="text-[10px] text-muted-foreground">Esc</span>
          )}
        </div>

        <div className={cn("overflow-y-auto py-1", compactMobile ? "max-h-[45vh]" : "max-h-64")}>
          {fileSearch.entries.length === 0 ? (
            <div className="px-3 py-4 text-center text-xs text-muted-foreground">
              {fileSearch.isPending ? "Searching files…" : "No matching workspace files"}
            </div>
          ) : (
            fileSearch.entries.map((entry, idx) => {
              const slash = entry.path.lastIndexOf("/");
              const fileName = slash >= 0 ? entry.path.slice(slash + 1) : entry.path;
              const dirName = slash >= 0 ? entry.path.slice(0, slash) : "";
              return (
                <button
                  key={entry.path}
                  type="button"
                  className={cn(
                    "flex w-full items-center gap-2.5 px-3 text-left",
                    compactMobile ? "min-h-11 py-2 text-sm" : "py-1.5 text-xs",
                    idx === clampedIndex ? "bg-accent text-foreground" : "hover:bg-accent/50",
                  )}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => {
                    onSelectFile(entry.path);
                    onClose();
                  }}
                >
                  <PierreEntryIcon
                    pathValue={entry.path}
                    kind="file"
                    theme={theme}
                    className={cn("shrink-0", compactMobile ? "size-4" : "size-3.5")}
                  />
                  {compactMobile ? (
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-foreground">{fileName}</div>
                      {dirName ? (
                        <div className="truncate font-mono text-[11px] text-muted-foreground">
                          {dirName}
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    <>
                      <span className="truncate font-medium">{fileName}</span>
                      {dirName ? (
                        <span className="ml-auto truncate font-mono text-[10.5px] text-muted-foreground">
                          {dirName}
                        </span>
                      ) : null}
                    </>
                  )}
                </button>
              );
            })
          )}
        </div>
      </div>
    </>
  );
}

function CodeQuickOpenLocalModal({
  mode,
  compactMobile,
  symbols,
  totalLines,
  onClose,
  onJumpToLine,
}: {
  readonly mode: "symbols" | "line";
  readonly compactMobile: boolean;
  readonly symbols: ReadonlyArray<CodeDocumentSymbol>;
  readonly totalLines: number;
  readonly onClose: () => void;
  readonly onJumpToLine: (line: number) => void;
}) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setQuery("");
    setActiveIndex(0);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [mode]);

  const filteredSymbols = useMemo(() => {
    if (mode !== "symbols") return [];
    const needle = query.trim().toLowerCase();
    if (!needle) return symbols;
    return symbols.filter((sym) => sym.name.toLowerCase().includes(needle));
  }, [mode, query, symbols]);

  const itemCount = mode === "symbols" ? filteredSymbols.length : 0;
  const clampedIndex = Math.min(activeIndex, Math.max(0, itemCount - 1));

  const submitCurrent = () => {
    if (mode === "line") {
      const parsed = Number.parseInt(query.replace(/^:/, "").trim(), 10);
      if (Number.isFinite(parsed) && parsed >= 1) {
        onJumpToLine(Math.min(Math.max(1, parsed), Math.max(1, totalLines)));
      }
      onClose();
      return;
    }
    const targetSym = filteredSymbols[clampedIndex];
    if (targetSym) {
      onJumpToLine(targetSym.line);
      onClose();
    }
  };

  return (
    <>
      <div
        aria-hidden
        className="absolute inset-0 z-40 bg-black/25"
        onMouseDown={(event) => {
          event.preventDefault();
          onClose();
        }}
        onClick={onClose}
      />
      <div
        className={cn(
          "absolute inset-x-0 z-50 mx-auto rounded-xl border border-border bg-popover shadow-2xl",
          compactMobile ? "top-2.5 w-[calc(100%-16px)] max-w-[460px]" : "top-10 w-[min(92%,460px)]",
        )}
        data-code-quick-open={mode}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
            return;
          }
          if (event.key === "ArrowDown" && itemCount > 0) {
            event.preventDefault();
            setActiveIndex((prev) => (prev + 1) % itemCount);
            return;
          }
          if (event.key === "ArrowUp" && itemCount > 0) {
            event.preventDefault();
            setActiveIndex((prev) => (prev - 1 + itemCount) % itemCount);
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            submitCurrent();
          }
        }}
      >
        <div
          className={cn(
            "flex items-center gap-2 border-b border-border px-3",
            compactMobile ? "py-2.5" : "py-2",
          )}
        >
          {mode === "line" ? (
            <Hash className="size-4 shrink-0 text-muted-foreground" />
          ) : (
            <Search className="size-4 shrink-0 text-muted-foreground" />
          )}
          <input
            ref={inputRef}
            type="text"
            inputMode={mode === "line" ? "numeric" : "text"}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            placeholder={
              mode === "symbols"
                ? "Go to symbol in file…"
                : `Go to line (1–${Math.max(1, totalLines)})…`
            }
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            className={cn(
              "min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground",
              compactMobile ? "text-base" : "text-xs",
            )}
          />
          {mode === "line" && compactMobile ? (
            <button
              type="button"
              onClick={submitCurrent}
              className="shrink-0 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground"
            >
              Go
            </button>
          ) : null}
          {compactMobile ? (
            <button
              type="button"
              onClick={onClose}
              className="shrink-0 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              Cancel
            </button>
          ) : (
            <span className="text-[10px] text-muted-foreground">Esc</span>
          )}
        </div>

        {mode === "line" ? (
          <div className="px-3 py-2 text-[11px] text-muted-foreground">
            Enter a line number between 1 and {Math.max(1, totalLines)}
            {compactMobile ? " and tap Go." : " and press Enter."}
          </div>
        ) : (
          <div className={cn("overflow-y-auto py-1", compactMobile ? "max-h-[45vh]" : "max-h-64")}>
            {filteredSymbols.length === 0 ? (
              <div className="px-3 py-4 text-center text-xs text-muted-foreground">
                No symbols found in this file
              </div>
            ) : (
              filteredSymbols.map((sym, idx) => (
                <button
                  key={`${sym.kind}:${sym.name}:${sym.line}`}
                  type="button"
                  className={cn(
                    "flex w-full items-center gap-2 px-3 text-left",
                    compactMobile ? "min-h-11 py-2 text-sm" : "py-1.5 text-xs",
                    idx === clampedIndex ? "bg-accent text-foreground" : "hover:bg-accent/50",
                  )}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => {
                    onJumpToLine(sym.line);
                    onClose();
                  }}
                >
                  <span className="w-12 shrink-0 rounded bg-muted px-1 py-0.5 text-center font-mono text-[10px] text-muted-foreground">
                    {sym.kind}
                  </span>
                  <span className="truncate font-mono">{sym.name}</span>
                  <span className="ml-auto font-mono text-[10.5px] text-muted-foreground">
                    L{sym.line}
                  </span>
                </button>
              ))
            )}
          </div>
        )}
      </div>
    </>
  );
}
