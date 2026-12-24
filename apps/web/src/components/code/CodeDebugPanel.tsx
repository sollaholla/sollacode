import type {
  CodeDebugLaunchConfig,
  CodeDebugSessionSnapshot,
  EnvironmentId,
} from "@t3tools/contracts";
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Bug,
  ChevronDown,
  ChevronRight,
  MessageSquarePlus,
  Pause,
  Play,
  Redo2,
  RotateCcw,
  Send,
  Square,
  Trash2,
} from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { SECTION_LABEL_CLASS } from "~/lib/typeScale";
import { codeIdeRpc } from "~/state/code";
import { useEnvironmentQuery } from "~/state/query";

import type { CodeBreakpoint } from "./codeIdeStore";

function basename(pathValue: string): string {
  const slash = pathValue.lastIndexOf("/");
  return slash >= 0 ? pathValue.slice(slash + 1) : pathValue;
}

export interface CodeDebugSidebarProps {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly activeTabPath: string | null;
  readonly breakpoints: ReadonlyArray<CodeBreakpoint>;
  readonly session: CodeDebugSessionSnapshot | null;
  readonly busy: boolean;
  readonly compactMobile?: boolean;
  readonly onStartSession: (input: {
    readonly runtime: "node" | "python";
    readonly program?: string;
    readonly args?: ReadonlyArray<string>;
    readonly attachPort?: number;
  }) => void;
  readonly onControl: (
    action: "continue" | "pause" | "stepOver" | "stepInto" | "stepOut" | "stop",
  ) => void;
  readonly onJumpToLocation: (relativePath: string, line: number, column?: number) => void;
  readonly onToggleBreakpointEnabled: (id: string) => void;
  readonly onRemoveBreakpoint: (id: string) => void;
  readonly onClearBreakpoints: () => void;
  readonly onSendDebugStateToChat: () => void;
}

export function CodeDebugSidebar({
  environmentId,
  cwd,
  activeTabPath,
  breakpoints,
  session,
  busy,
  compactMobile = false,
  onStartSession,
  onControl,
  onJumpToLocation,
  onToggleBreakpointEnabled,
  onRemoveBreakpoint,
  onClearBreakpoints,
  onSendDebugStateToChat,
}: CodeDebugSidebarProps) {
  const detectQuery = useEnvironmentQuery(
    codeIdeRpc.debugDetectConfigs({
      environmentId,
      input: {
        cwd,
        ...(activeTabPath ? { activeFilePath: activeTabPath } : {}),
      },
    }),
  );

  const configs: ReadonlyArray<CodeDebugLaunchConfig> = detectQuery.data?.configs ?? [];
  const [selectedConfigId, setSelectedConfigId] = useState<string>("");
  const [customProgram, setCustomProgram] = useState("");
  const [customRuntime, setCustomRuntime] = useState<"node" | "python">("node");
  const [customRuntimeTouched, setCustomRuntimeTouched] = useState(false);
  const [attachMode, setAttachMode] = useState(false);
  const [attachPort, setAttachPort] = useState("9229");
  const [callStackOpen, setCallStackOpen] = useState(true);
  const [variablesOpen, setVariablesOpen] = useState(true);
  const [breakpointsOpen, setBreakpointsOpen] = useState(true);

  const effectiveConfig = configs.find((cfg) => cfg.id === selectedConfigId) ?? configs[0] ?? null;

  const isRunning =
    session !== null &&
    (session.status === "starting" || session.status === "running" || session.status === "paused");
  const isPaused = session?.status === "paused";

  const handleLaunch = () => {
    if (attachMode) {
      const parsedPort = Number.parseInt(attachPort.trim(), 10);
      if (!Number.isFinite(parsedPort) || parsedPort < 1 || parsedPort > 65535) return;
      onStartSession({ runtime: "node", attachPort: parsedPort });
      return;
    }
    if (effectiveConfig && !customProgram.trim() && !customRuntimeTouched) {
      onStartSession({
        runtime: effectiveConfig.runtime,
        program: effectiveConfig.program,
        args: effectiveConfig.args,
      });
      return;
    }
    const program = customProgram.trim() || effectiveConfig?.program || activeTabPath || "";
    if (!program) return;
    onStartSession({ runtime: customRuntime, program });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-code-debug-sidebar>
      {/* Launch / Active Controls */}
      <div className="flex shrink-0 flex-col gap-2 border-b border-border p-2.5">
        {!isRunning ? (
          <>
            <div className="flex items-center gap-1 text-caption">
              <button
                type="button"
                aria-pressed={!attachMode}
                onClick={() => setAttachMode(false)}
                className={cn(
                  "inline-flex min-h-6 items-center justify-center rounded px-2 py-0.5 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  !attachMode
                    ? "bg-[var(--gold-tint)] text-foreground"
                    : "text-muted-foreground hover:bg-accent",
                )}
              >
                Launch
              </button>
              <button
                type="button"
                aria-pressed={attachMode}
                onClick={() => setAttachMode(true)}
                className={cn(
                  "inline-flex min-h-6 items-center justify-center rounded px-2 py-0.5 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  attachMode
                    ? "bg-[var(--gold-tint)] text-foreground"
                    : "text-muted-foreground hover:bg-accent",
                )}
              >
                Attach Port
              </button>
            </div>

            {attachMode ? (
              <div className="flex items-center gap-1.5">
                <input
                  type="number"
                  value={attachPort}
                  onChange={(event) => setAttachPort(event.target.value)}
                  placeholder="9229"
                  aria-label="Node Inspector port"
                  className={cn(
                    "min-w-0 flex-1 rounded-md border border-border bg-card px-2 font-mono text-foreground outline-none focus:border-primary/60 focus:ring-2 focus:ring-ring/60 focus-visible:ring-ring",
                    compactMobile ? "h-9 text-base" : "h-7 text-xs",
                  )}
                />
                <Button type="button" size="xs" disabled={busy} onClick={handleLaunch}>
                  <Play className="mr-1 size-3" />
                  Attach
                </Button>
              </div>
            ) : (
              <>
                {configs.length > 0 ? (
                  <select
                    value={effectiveConfig?.id ?? ""}
                    onChange={(event) => {
                      setSelectedConfigId(event.target.value);
                      setCustomProgram("");
                      setCustomRuntimeTouched(false);
                    }}
                    aria-label="Debug launch configuration"
                    className={cn(
                      "w-full rounded-md border border-border bg-card px-2 text-foreground outline-none focus:border-primary/60 focus:ring-2 focus:ring-ring/60 focus-visible:ring-ring",
                      compactMobile ? "h-9 text-base" : "h-7 text-xs",
                    )}
                  >
                    {configs.map((cfg) => (
                      <option key={cfg.id} value={cfg.id}>
                        {cfg.name}
                      </option>
                    ))}
                  </select>
                ) : null}
                <div className="flex items-center gap-1">
                  <select
                    value={customRuntime}
                    onChange={(event) => {
                      setCustomRuntime(event.target.value === "python" ? "python" : "node");
                      setCustomRuntimeTouched(true);
                    }}
                    aria-label="Debug runtime"
                    className={cn(
                      "shrink-0 rounded-md border border-border bg-card px-1.5 text-foreground outline-none focus:border-primary/60 focus:ring-2 focus:ring-ring/60 focus-visible:ring-ring",
                      compactMobile ? "h-9 w-24 text-base" : "h-7 w-20 text-caption",
                    )}
                  >
                    <option value="node">Node</option>
                    <option value="python">Python</option>
                  </select>
                  <input
                    type="text"
                    value={customProgram}
                    onChange={(event) => setCustomProgram(event.target.value)}
                    placeholder={effectiveConfig?.program ?? activeTabPath ?? "path/to/script.ts"}
                    aria-label="Script path to debug"
                    className={cn(
                      "min-w-0 flex-1 rounded-md border border-border bg-card px-2 font-mono text-foreground outline-none focus:border-primary/60 focus:ring-2 focus:ring-ring/60 focus-visible:ring-ring",
                      compactMobile ? "h-9 text-base" : "h-7 text-caption",
                    )}
                  />
                </div>
                <Button
                  type="button"
                  size="sm"
                  className="w-full"
                  disabled={busy || (!effectiveConfig && !customProgram.trim() && !activeTabPath)}
                  onClick={handleLaunch}
                >
                  <Play className="mr-1.5 size-3.5" />
                  Start Debugging
                </Button>
              </>
            )}
          </>
        ) : (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 font-medium">
                <span
                  className={cn(
                    "size-2 rounded-full",
                    isPaused ? "bg-amber-500" : "bg-emerald-500",
                  )}
                />
                {isPaused ? `Paused (${session.stopReason ?? "breakpoint"})` : "Running"}
              </span>
              <span className="truncate font-mono text-micro text-muted-foreground">
                {session.runtime}
              </span>
            </div>
            <div className="flex items-center gap-1">
              {isPaused ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="default"
                        aria-label="Continue"
                        onClick={() => onControl("continue")}
                      />
                    }
                  >
                    <Play className="size-3.5" />
                  </TooltipTrigger>
                  <TooltipPopup>Continue</TooltipPopup>
                </Tooltip>
              ) : (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="outline"
                        disabled={session.runtime === "python"}
                        aria-label="Pause"
                        onClick={() => onControl("pause")}
                      />
                    }
                  >
                    <Pause className="size-3.5" />
                  </TooltipTrigger>
                  <TooltipPopup>
                    {session.runtime === "python"
                      ? "Python pauses automatically at breakpoints"
                      : "Pause"}
                  </TooltipPopup>
                </Tooltip>
              )}
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      disabled={!isPaused}
                      aria-label="Step Over"
                      onClick={() => onControl("stepOver")}
                    />
                  }
                >
                  <Redo2 className="size-3.5" />
                </TooltipTrigger>
                <TooltipPopup>Step Over</TooltipPopup>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      disabled={!isPaused}
                      aria-label="Step Into"
                      onClick={() => onControl("stepInto")}
                    />
                  }
                >
                  <ArrowDownToLine className="size-3.5" />
                </TooltipTrigger>
                <TooltipPopup>Step Into</TooltipPopup>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      disabled={!isPaused}
                      aria-label="Step Out"
                      onClick={() => onControl("stepOut")}
                    />
                  }
                >
                  <ArrowUpFromLine className="size-3.5" />
                </TooltipTrigger>
                <TooltipPopup>Step Out</TooltipPopup>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label="Stop Debugging"
                      onClick={() => onControl("stop")}
                    />
                  }
                >
                  <Square className="size-3.5 text-destructive" />
                </TooltipTrigger>
                <TooltipPopup>Stop</TooltipPopup>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      className="ml-auto"
                      aria-label="Send debug state to chat"
                      onClick={onSendDebugStateToChat}
                    />
                  }
                >
                  <MessageSquarePlus className="size-3.5 text-gold-600 dark:text-gold-400" />
                </TooltipTrigger>
                <TooltipPopup>Send stack & variables to Chat</TooltipPopup>
              </Tooltip>
            </div>
          </div>
        )}
        {session?.status === "error" && session.errorMessage ? (
          <div className="rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-caption text-destructive">
            {session.errorMessage}
          </div>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {/* Call Stack */}
        <div className="border-b border-border">
          <button
            type="button"
            aria-expanded={callStackOpen}
            onClick={() => setCallStackOpen((v) => !v)}
            className={cn(
              SECTION_LABEL_CLASS,
              "flex min-h-6 w-full items-center gap-1 px-2 py-1 text-muted-foreground hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            )}
          >
            {callStackOpen ? (
              <ChevronDown className="size-3" />
            ) : (
              <ChevronRight className="size-3" />
            )}
            <span>Call Stack</span>
            {session && session.callFrames.length > 0 ? (
              <span className="ml-auto font-mono text-micro">{session.callFrames.length}</span>
            ) : null}
          </button>
          {callStackOpen ? (
            <div className="pb-1.5">
              {!session || session.callFrames.length === 0 ? (
                <div className="px-3 py-1.5 text-caption text-muted-foreground">
                  {isRunning ? "Running…" : "Not paused."}
                </div>
              ) : (
                session.callFrames.map((frame, frameOrder) => (
                  <button
                    key={frame.id}
                    type="button"
                    disabled={!frame.relativePath}
                    onClick={() => {
                      if (frame.relativePath) {
                        onJumpToLocation(frame.relativePath, frame.line, frame.column);
                      }
                    }}
                    className={cn(
                      "flex min-h-6 w-full items-center gap-1.5 px-3 py-1 text-left font-mono text-caption focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      frame.relativePath
                        ? "text-foreground hover:bg-accent/60"
                        : "cursor-default text-muted-foreground",
                      frameOrder === 0 && "bg-amber-500/12",
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate">{frame.name}</span>
                    {frame.relativePath ? (
                      <span className="shrink-0 text-micro text-muted-foreground">
                        {basename(frame.relativePath)}:{frame.line}
                      </span>
                    ) : null}
                  </button>
                ))
              )}
            </div>
          ) : null}
        </div>

        {/* Variables / Scopes */}
        <div className="border-b border-border">
          <button
            type="button"
            aria-expanded={variablesOpen}
            onClick={() => setVariablesOpen((v) => !v)}
            className={cn(
              SECTION_LABEL_CLASS,
              "flex min-h-6 w-full items-center gap-1 px-2 py-1 text-muted-foreground hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            )}
          >
            {variablesOpen ? (
              <ChevronDown className="size-3" />
            ) : (
              <ChevronRight className="size-3" />
            )}
            <span>Variables</span>
          </button>
          {variablesOpen ? (
            <div className="pb-1.5">
              {!session || session.scopes.length === 0 ? (
                <div className="px-3 py-1.5 text-caption text-muted-foreground">
                  Pause execution to inspect local variables.
                </div>
              ) : (
                session.scopes.map((scope) => (
                  <div key={scope.name} className="px-2.5 py-1">
                    <div className={cn(SECTION_LABEL_CLASS, "mb-0.5 text-muted-foreground")}>
                      {scope.name}
                    </div>
                    {scope.variables.length === 0 ? (
                      <div className="pl-2 text-caption text-muted-foreground">(empty)</div>
                    ) : (
                      scope.variables.map((v) => (
                        <div
                          key={`${scope.name}:${v.name}`}
                          className="flex items-baseline gap-1.5 py-0.5 pl-2 font-mono text-caption"
                        >
                          <span className="shrink-0 text-sky-700 dark:text-sky-400">{v.name}:</span>
                          <span className="min-w-0 flex-1 truncate text-foreground" title={v.value}>
                            {v.value}
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                ))
              )}
            </div>
          ) : null}
        </div>

        {/* Breakpoints */}
        <div>
          <div className="flex items-center justify-between px-2 py-0.5">
            <button
              type="button"
              aria-expanded={breakpointsOpen}
              onClick={() => setBreakpointsOpen((v) => !v)}
              className={cn(
                SECTION_LABEL_CLASS,
                "flex min-h-6 flex-1 items-center gap-1 rounded text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              )}
            >
              {breakpointsOpen ? (
                <ChevronDown className="size-3" />
              ) : (
                <ChevronRight className="size-3" />
              )}
              <span>Breakpoints</span>
              <span className="ml-1 font-mono text-micro">{breakpoints.length}</span>
            </button>
            {breakpoints.length > 0 ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                title="Remove all breakpoints"
                aria-label="Remove all breakpoints"
                onClick={onClearBreakpoints}
              >
                <RotateCcw className="size-3" />
              </Button>
            ) : null}
          </div>
          {breakpointsOpen ? (
            <div className="pb-2">
              {breakpoints.length === 0 ? (
                <div className="px-3 py-1.5 text-caption text-muted-foreground">
                  Click the left editor gutter to toggle breakpoints. Right-click to add a
                  condition.
                </div>
              ) : (
                breakpoints.map((bp) => (
                  <div
                    key={bp.id}
                    className="group flex items-center gap-1 px-1.5 py-0.5 text-xs hover:bg-accent/50"
                  >
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={bp.enabled}
                      onClick={() => onToggleBreakpointEnabled(bp.id)}
                      aria-label={`Toggle breakpoint at ${bp.relativePath}:${bp.line}`}
                      className="inline-flex size-6 shrink-0 items-center justify-center rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span
                        aria-hidden
                        className={cn(
                          "size-3.5 rounded-sm border transition-colors",
                          bp.enabled
                            ? "border-red-500 bg-red-500"
                            : "border-muted-foreground/60 bg-transparent",
                        )}
                      />
                    </button>
                    <button
                      type="button"
                      onClick={() => onJumpToLocation(bp.relativePath, bp.line)}
                      className="flex min-h-6 min-w-0 flex-1 flex-col justify-center rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span className="truncate font-mono text-caption text-foreground">
                        {basename(bp.relativePath)}:{bp.line}
                      </span>
                      {bp.condition ? (
                        <span className="truncate font-mono text-micro text-amber-800 dark:text-amber-400">
                          if ({bp.condition})
                        </span>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      aria-label={`Remove breakpoint at ${basename(bp.relativePath)}:${bp.line}`}
                      onClick={() => onRemoveBreakpoint(bp.id)}
                      className="inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground opacity-0 hover:bg-accent hover:text-destructive group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:opacity-100"
                    >
                      <Trash2 className="size-3" />
                    </button>
                  </div>
                ))
              )}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function CodeDebugConsole({
  session,
  compactMobile = false,
  onEvaluate,
}: {
  readonly session: CodeDebugSessionSnapshot | null;
  readonly compactMobile?: boolean;
  readonly onEvaluate: (expression: string) => Promise<void>;
}) {
  const [expr, setExpr] = useState("");
  const [evaluating, setEvaluating] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = expr.trim();
    if (!trimmed || !session || evaluating) return;
    setEvaluating(true);
    try {
      await onEvaluate(trimmed);
      setExpr("");
    } finally {
      setEvaluating(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col" data-code-debug-console>
      <div className="min-h-0 flex-1 overflow-y-auto font-mono text-caption leading-relaxed">
        {!session || session.consoleEntries.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-6 font-sans text-xs text-muted-foreground">
            <Bug className="size-3.5" />
            <span>
              Launch or attach a debug session to stream console output and evaluate expressions.
            </span>
          </div>
        ) : (
          session.consoleEntries.map((entry) => (
            <pre
              key={entry.id}
              className={cn(
                "whitespace-pre-wrap break-words px-1 py-0.5",
                entry.stream === "stderr"
                  ? "text-destructive"
                  : entry.stream === "system"
                    ? "text-muted-foreground italic"
                    : entry.stream === "eval"
                      ? "text-sky-700 dark:text-sky-400"
                      : "text-foreground",
              )}
            >
              {entry.text}
            </pre>
          ))
        )}
      </div>
      <form
        onSubmit={(event) => void submit(event)}
        className="mt-1 flex shrink-0 items-center gap-1.5 border-t border-border pt-1.5 focus-within:border-primary/60"
      >
        <span className="font-mono text-xs text-muted-foreground">&gt;</span>
        <input
          type="text"
          value={expr}
          onChange={(event) => setExpr(event.target.value)}
          disabled={!session || session.status === "stopped" || evaluating}
          aria-label="Evaluate debug expression"
          placeholder={
            session?.status === "paused"
              ? "Evaluate expression in paused frame…"
              : "Pause at a breakpoint to evaluate expressions…"
          }
          className={cn(
            "min-w-0 flex-1 rounded bg-transparent px-1 font-mono text-foreground outline-none placeholder:text-muted-foreground focus:ring-2 focus:ring-ring/60 focus-visible:ring-ring disabled:opacity-50",
            compactMobile ? "h-9 text-base" : "h-7 text-xs",
          )}
        />
        <Button
          type="submit"
          size="icon-xs"
          variant="ghost"
          disabled={!session || session.status === "stopped" || !expr.trim() || evaluating}
          aria-label="Evaluate expression"
        >
          <Send className="size-3" />
        </Button>
      </form>
    </div>
  );
}
