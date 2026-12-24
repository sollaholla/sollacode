import type { TurnId } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  Columns2Icon,
  EllipsisIcon,
  PanelLeftIcon,
  PilcrowIcon,
  Rows3Icon,
  SearchIcon,
  TextWrapIcon,
} from "lucide-react";

import type { DiffRenderMode } from "~/diffPanelStore";
import type { BaseRefChoice } from "~/lib/baseRefChoices";
import { isMacPlatform } from "~/lib/utils";
import { formatShortTimestamp } from "~/timestampFormat";
import type { TurnDiffSummary } from "~/types";

import { DiffStatLabel } from "../chat/DiffStatLabel";
import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxTrigger,
} from "../ui/combobox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../ui/menu";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { AUTOMATIC_BASE_REF } from "./styles";
import { cn } from "../../lib/utils";
import { TABLE_HEAD_CLASS } from "../../lib/typeScale";

export interface DiffPanelHeaderProps {
  readonly selectedScopeLabel: string;
  readonly selectedTurnId: TurnId | null;
  readonly selectedGitScope: "branch" | "unstaged";
  readonly selectedTurn: TurnDiffSummary | undefined;
  readonly latestTurn: TurnDiffSummary | undefined;
  readonly orderedTurnDiffSummaries: ReadonlyArray<TurnDiffSummary>;
  readonly inferredCheckpointTurnCountByTurnId: Readonly<Record<string, number>>;
  readonly timestampFormat: TimestampFormat;
  readonly selectedGitSource:
    | { readonly headRef?: string | null; readonly baseRef?: string | null }
    | undefined;
  readonly selectedBaseRef: string | null;
  readonly baseRefQuery: string;
  readonly baseRefChoices: ReadonlyArray<BaseRefChoice>;
  readonly baseRefItems: ReadonlyArray<string>;
  readonly filteredBaseRefItems: ReadonlyArray<string>;
  readonly valueForBaseRefChoice: (choice: BaseRefChoice) => string;
  readonly fileCount: number;
  readonly diffLineStat: { readonly additions: number; readonly deletions: number };
  readonly fileRailOpen: boolean;
  readonly findOpen: boolean;
  readonly allDiffFilesCollapsed: boolean;
  readonly diffRenderMode: DiffRenderMode;
  readonly wordWrap: boolean;
  readonly diffIgnoreWhitespace: boolean;
  readonly onSelectGitScope: (scope: "branch" | "unstaged") => void;
  readonly onSelectTurn: (turnId: TurnId) => void;
  readonly onSelectBranchBaseRef: (baseRef: string | null) => void;
  readonly onBaseRefQueryChange: (query: string) => void;
  readonly onFileRailOpenChange: (open: boolean) => void;
  readonly onFindToggle: (open: boolean) => void;
  readonly onToggleAllDiffFilesCollapsed: () => void;
  readonly onDiffRenderModeChange: (mode: DiffRenderMode) => void;
  readonly onWordWrapChange: (wrap: boolean) => void;
  readonly onDiffIgnoreWhitespaceChange: (ignore: boolean) => void;
}

export function DiffPanelHeader({
  selectedScopeLabel,
  selectedTurnId,
  selectedGitScope,
  selectedTurn,
  latestTurn,
  orderedTurnDiffSummaries,
  inferredCheckpointTurnCountByTurnId,
  timestampFormat,
  selectedGitSource,
  selectedBaseRef,
  baseRefQuery,
  baseRefChoices,
  baseRefItems,
  filteredBaseRefItems,
  valueForBaseRefChoice,
  fileCount,
  diffLineStat,
  fileRailOpen,
  findOpen,
  allDiffFilesCollapsed,
  diffRenderMode,
  wordWrap,
  diffIgnoreWhitespace,
  onSelectGitScope,
  onSelectTurn,
  onSelectBranchBaseRef,
  onBaseRefQueryChange,
  onFileRailOpenChange,
  onFindToggle,
  onToggleAllDiffFilesCollapsed,
  onDiffRenderModeChange,
  onWordWrapChange,
  onDiffIgnoreWhitespaceChange,
}: DiffPanelHeaderProps) {
  return (
    <>
      <div className="flex min-w-0 flex-1 items-center gap-3 [-webkit-app-region:no-drag]">
        <DropdownMenu>
          <DropdownMenuTrigger
            className="relative inline-flex h-6 min-w-12 max-md:h-11 max-md:min-h-11 pointer-coarse:h-11 pointer-coarse:min-h-11 max-w-full items-center gap-1 rounded-md bg-muted/70 px-2 text-xs font-medium text-foreground outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11"
            aria-label={`Diff scope: ${selectedScopeLabel}`}
          >
            <span className="truncate">{selectedScopeLabel}</span>
            <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-60">
            <DropdownMenuItem
              className={
                selectedTurnId === null && selectedGitScope === "unstaged"
                  ? "bg-foreground/[0.08]"
                  : undefined
              }
              onClick={() => onSelectGitScope("unstaged")}
            >
              <span>Working tree</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              className={
                selectedTurnId === null && selectedGitScope === "branch"
                  ? "bg-foreground/[0.08]"
                  : undefined
              }
              onClick={() => onSelectGitScope("branch")}
            >
              <span>Branch changes</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              className={
                selectedTurnId !== null && selectedTurn?.turnId === latestTurn?.turnId
                  ? "bg-foreground/[0.08]"
                  : undefined
              }
              onClick={() => {
                if (latestTurn) onSelectTurn(latestTurn.turnId);
              }}
            >
              <span>Latest turn</span>
            </DropdownMenuItem>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>Turn</DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-64">
                {orderedTurnDiffSummaries.map((summary) => {
                  const turnCount =
                    summary.checkpointTurnCount ??
                    inferredCheckpointTurnCountByTurnId[summary.turnId] ??
                    "?";
                  return (
                    <DropdownMenuItem
                      key={summary.turnId}
                      className={
                        summary.turnId === selectedTurn?.turnId ? "bg-foreground/[0.08]" : undefined
                      }
                      onClick={() => onSelectTurn(summary.turnId)}
                    >
                      <span>Turn {turnCount}</span>
                      <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                        {formatShortTimestamp(summary.completedAt, timestampFormat)}
                      </span>
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </DropdownMenuContent>
        </DropdownMenu>
        {selectedTurnId === null && selectedGitScope === "branch" && selectedGitSource?.baseRef && (
          <div
            className="flex min-w-0 max-w-full items-center gap-2 overflow-hidden text-xs text-muted-foreground"
            title={`${selectedGitSource.headRef ?? "HEAD"} → ${selectedGitSource.baseRef}`}
            aria-label={`Comparing ${selectedGitSource.headRef ?? "HEAD"} against ${selectedGitSource.baseRef}`}
          >
            <span className="min-w-0 max-w-48 truncate">{selectedGitSource.headRef ?? "HEAD"}</span>
            <ArrowRightIcon className="size-3.5 shrink-0 opacity-70" />
            <Combobox
              items={baseRefItems}
              filteredItems={filteredBaseRefItems}
              value={selectedBaseRef ?? AUTOMATIC_BASE_REF}
              onOpenChange={(open) => {
                if (!open) onBaseRefQueryChange("");
              }}
              onValueChange={(value) => {
                if (!value) return;
                onSelectBranchBaseRef(value === AUTOMATIC_BASE_REF ? null : value);
              }}
            >
              <ComboboxTrigger
                className="relative inline-flex min-w-0 max-w-48 items-center gap-1 rounded-md px-1.5 py-1 max-md:min-h-11 pointer-coarse:min-h-11 outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11"
                aria-label={`Change comparison target. Currently ${selectedGitSource.baseRef}`}
              >
                <span className="min-w-0 truncate">{selectedGitSource.baseRef}</span>
                <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
              </ComboboxTrigger>
              <ComboboxPopup
                align="start"
                className="w-72 min-w-0 max-w-[calc(100vw-1rem)] overflow-hidden [&>[data-slot=combobox-popup]]:min-w-0 [&>[data-slot=combobox-popup]]:overflow-hidden"
              >
                <div className="min-w-0 shrink-0 px-3 pt-2.5">
                  <div className="relative -translate-y-px border-b border-border/70 pb-1.5 transition-colors focus-within:border-ring">
                    <SearchIcon
                      aria-hidden="true"
                      className="pointer-events-none absolute top-1/2 left-0 size-4 shrink-0 -translate-y-1/2 text-muted-foreground/55"
                    />
                    <ComboboxInput
                      className="[&_input]:h-11 [&_input]:ps-5 [&_input]:font-sans [&_input]:leading-11 sm:[&_input]:h-6.5 sm:[&_input]:leading-6.5 pointer-coarse:[&_input]:h-11 pointer-coarse:[&_input]:leading-11"
                      inputClassName="rounded-none bg-transparent text-base sm:text-sm"
                      placeholder="Search refs..."
                      showTrigger={false}
                      size="sm"
                      unstyled
                      value={baseRefQuery}
                      onChange={(event) => onBaseRefQueryChange(event.target.value)}
                    />
                  </div>
                </div>
                <div
                  className={cn(
                    TABLE_HEAD_CLASS,
                    "grid shrink-0 grid-cols-[1rem_minmax(0,1fr)] items-center gap-2 border-b border-border/70 ps-3 pe-6.5 pt-2 pb-1.5 text-muted-foreground",
                  )}
                >
                  <span aria-hidden="true" />
                  <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_2rem] items-center">
                    <span>Branch</span>
                    <span className="text-right">Remote</span>
                  </div>
                </div>
                <ComboboxEmpty>No matching refs.</ComboboxEmpty>
                <ComboboxList className="max-h-64 min-w-0 overflow-x-hidden">
                  <ComboboxItem
                    className="min-h-11 sm:min-h-8 sm:h-8 pointer-coarse:min-h-11 w-full min-w-0 grid-cols-[1rem_minmax(0,1fr)] py-0"
                    contentClassName="w-full min-w-0 overflow-hidden"
                    value={AUTOMATIC_BASE_REF}
                  >
                    <span className="block min-w-0 truncate">Automatic</span>
                  </ComboboxItem>
                  {baseRefChoices.map((choice) => {
                    const item = valueForBaseRefChoice(choice);
                    const hasBoth = choice.local !== null && choice.remote !== null;
                    const useRemote = choice.remote?.name === item;
                    return (
                      <ComboboxItem
                        key={choice.id}
                        className="min-h-11 sm:min-h-8 sm:h-8 pointer-coarse:min-h-11 w-full min-w-0 grid-cols-[1rem_minmax(0,1fr)] py-0"
                        contentClassName="w-full min-w-0 overflow-hidden"
                        value={item}
                      >
                        <div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_2rem] items-center overflow-hidden">
                          <span className="block min-w-0 truncate pe-2">{choice.label}</span>
                          {hasBoth ? (
                            <div
                              className="flex justify-end"
                              onClick={(event) => event.stopPropagation()}
                              onPointerDown={(event) => event.stopPropagation()}
                            >
                              <Switch
                                aria-label={`Use remote version of ${choice.label}`}
                                checked={useRemote}
                                className="[--thumb-size:--spacing(3)]"
                                onCheckedChange={(checked) => {
                                  const nextRef = checked
                                    ? choice.remote?.name
                                    : choice.local?.name;
                                  if (nextRef) onSelectBranchBaseRef(nextRef);
                                }}
                              />
                            </div>
                          ) : choice.remote ? (
                            <span
                              className="flex justify-end text-muted-foreground"
                              title="Remote only"
                            >
                              <CheckIcon aria-hidden="true" className="size-3" />
                            </span>
                          ) : null}
                        </div>
                      </ComboboxItem>
                    );
                  })}
                </ComboboxList>
              </ComboboxPopup>
            </Combobox>
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1 max-md:gap-1.5 pointer-coarse:gap-1.5 [-webkit-app-region:no-drag]">
        {fileCount > 0 && (
          <DiffStatLabel
            additions={diffLineStat.additions}
            deletions={diffLineStat.deletions}
            className="mr-1 hidden text-caption @[30rem]/diff-header:inline-flex"
            layout="inline"
          />
        )}
        {fileCount > 0 && (
          <>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Toggle
                    className="max-md:size-11 pointer-coarse:size-11"
                    aria-label={
                      fileRailOpen ? "Hide changed files list" : "Show changed files list"
                    }
                    variant="outline"
                    size="xs"
                    pressed={fileRailOpen}
                    onPressedChange={(pressed) => onFileRailOpenChange(Boolean(pressed))}
                  />
                }
              >
                <PanelLeftIcon className="size-3" />
                <span className="ml-1 hidden font-mono text-micro tabular-nums @[24rem]/diff-header:inline">
                  {fileCount}
                </span>
              </TooltipTrigger>
              <TooltipPopup side="top">
                {fileRailOpen ? "Hide changed files list" : "Show changed files list"}
              </TooltipPopup>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Toggle
                    className="max-md:size-11 pointer-coarse:size-11"
                    aria-label={findOpen ? "Close find in diff" : "Find in diff"}
                    variant="outline"
                    size="xs"
                    pressed={findOpen}
                    onPressedChange={(pressed) => onFindToggle(Boolean(pressed))}
                  />
                }
              >
                <SearchIcon className="size-3" />
              </TooltipTrigger>
              <TooltipPopup side="top">
                Find in diff (
                {typeof navigator !== "undefined" && isMacPlatform(navigator.platform)
                  ? "⌘F"
                  : "Ctrl+F"}
                )
              </TooltipPopup>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="outline"
                    className="hidden @[30rem]/diff-header:inline-flex max-md:size-11 pointer-coarse:size-11"
                    aria-label={allDiffFilesCollapsed ? "Expand all files" : "Collapse all files"}
                    onClick={onToggleAllDiffFilesCollapsed}
                  />
                }
              >
                {allDiffFilesCollapsed ? (
                  <ChevronsUpDownIcon className="size-3" />
                ) : (
                  <ChevronsDownUpIcon className="size-3" />
                )}
              </TooltipTrigger>
              <TooltipPopup side="top">
                {allDiffFilesCollapsed ? "Expand all files" : "Collapse all files"}
              </TooltipPopup>
            </Tooltip>
          </>
        )}
        <ToggleGroup
          className="hidden shrink-0 @[30rem]/diff-header:inline-flex"
          variant="outline"
          size="xs"
          value={[diffRenderMode]}
          onValueChange={(value) => {
            const next = value[0];
            if (next === "stacked" || next === "split") {
              onDiffRenderModeChange(next);
            }
          }}
        >
          <Toggle
            className="pointer-coarse:min-w-11 pointer-coarse:h-11"
            aria-label="Stacked diff view"
            value="stacked"
          >
            <Rows3Icon className="size-3" />
          </Toggle>
          <Toggle
            className="pointer-coarse:min-w-11 pointer-coarse:h-11"
            aria-label="Split diff view"
            value="split"
          >
            <Columns2Icon className="size-3" />
          </Toggle>
        </ToggleGroup>
        <Tooltip>
          <TooltipTrigger
            render={
              <Toggle
                className="hidden @[30rem]/diff-header:inline-flex max-md:size-11 pointer-coarse:size-11"
                aria-label={wordWrap ? "Disable diff line wrapping" : "Enable diff line wrapping"}
                variant="outline"
                size="xs"
                pressed={wordWrap}
                onPressedChange={(pressed) => {
                  onWordWrapChange(Boolean(pressed));
                }}
              />
            }
          >
            <TextWrapIcon className="size-3" />
          </TooltipTrigger>
          <TooltipPopup side="top">
            {wordWrap ? "Disable line wrapping" : "Enable line wrapping"}
          </TooltipPopup>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <Toggle
                className="hidden @[30rem]/diff-header:inline-flex max-md:size-11 pointer-coarse:size-11"
                aria-label={
                  diffIgnoreWhitespace ? "Show whitespace changes" : "Hide whitespace changes"
                }
                variant="outline"
                size="xs"
                pressed={diffIgnoreWhitespace}
                onPressedChange={(pressed) => {
                  onDiffIgnoreWhitespaceChange(Boolean(pressed));
                }}
              />
            }
          >
            <PilcrowIcon className="size-3" />
          </TooltipTrigger>
          <TooltipPopup side="top">
            {diffIgnoreWhitespace ? "Show whitespace changes" : "Hide whitespace changes"}
          </TooltipPopup>
        </Tooltip>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="outline"
                className="@[30rem]/diff-header:hidden max-md:size-11 pointer-coarse:size-11"
                aria-label="Diff display options"
              />
            }
          >
            <EllipsisIcon className="size-3.5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuItem onClick={() => onDiffRenderModeChange("stacked")}>
              <Rows3Icon className="size-3.5 text-muted-foreground" />
              <span>Stacked diff view</span>
              {diffRenderMode === "stacked" ? (
                <CheckIcon className="ml-auto size-3.5 text-foreground" />
              ) : null}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => onDiffRenderModeChange("split")}>
              <Columns2Icon className="size-3.5 text-muted-foreground" />
              <span>Split diff view</span>
              {diffRenderMode === "split" ? (
                <CheckIcon className="ml-auto size-3.5 text-foreground" />
              ) : null}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => onWordWrapChange(!wordWrap)}>
              <TextWrapIcon className="size-3.5 text-muted-foreground" />
              <span>{wordWrap ? "Disable line wrapping" : "Enable line wrapping"}</span>
              {wordWrap ? <CheckIcon className="ml-auto size-3.5 text-foreground" /> : null}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => onDiffIgnoreWhitespaceChange(!diffIgnoreWhitespace)}>
              <PilcrowIcon className="size-3.5 text-muted-foreground" />
              <span>
                {diffIgnoreWhitespace ? "Show whitespace changes" : "Hide whitespace changes"}
              </span>
              {diffIgnoreWhitespace ? (
                <CheckIcon className="ml-auto size-3.5 text-foreground" />
              ) : null}
            </DropdownMenuItem>
            {fileCount > 0 ? (
              <DropdownMenuItem onClick={onToggleAllDiffFilesCollapsed}>
                {allDiffFilesCollapsed ? (
                  <ChevronsUpDownIcon className="size-3.5 text-muted-foreground" />
                ) : (
                  <ChevronsDownUpIcon className="size-3.5 text-muted-foreground" />
                )}
                <span>{allDiffFilesCollapsed ? "Expand all files" : "Collapse all files"}</span>
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </>
  );
}
