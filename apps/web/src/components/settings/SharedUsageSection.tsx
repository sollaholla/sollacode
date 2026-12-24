import {
  DEFAULT_SHARED_USAGE_BUDGET_CONFIG,
  type ProviderInstanceId,
  type ServerSettingsPatch,
  type SharedHostUsageSummary,
  type SharedUsageBreakdown,
  type SharedUsageBudgetConfig,
  type SharedUsageSnapshot,
} from "@t3tools/contracts";
import { providerDisplayLabel } from "@t3tools/shared/model";
import { AlertTriangleIcon, ChevronDownIcon, RefreshCwIcon, RotateCcwIcon } from "lucide-react";
import { useEffect, useId, useState } from "react";

import { usePrimarySettings, useUpdatePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { TABLE_HEAD_CLASS } from "../../lib/typeScale";
import { usePrimaryEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";

const UNSUPPORTED_METRIC_LABELS: Readonly<Record<string, string>> = {
  providerTokenUsage: "Provider token counts (showing byte-length estimates separately)",
  cachedInputTokens: "Cached input tokens",
  cacheWriteTokens: "Cache write tokens",
  reasoningTokens: "Reasoning tokens",
};

function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value) || value === 0) return "0";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}k`;
  return Math.round(value).toLocaleString("en-US");
}

function formatWeighted(value: number): string {
  if (!Number.isFinite(value) || value === 0) return "0";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}k`;
  return Number.isInteger(value) ? value.toLocaleString("en-US") : value.toFixed(1);
}

function formatShortTime(iso: string | null): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return iso;
  }
}

function formatUnsupportedMetric(metric: string): string {
  return UNSUPPORTED_METRIC_LABELS[metric] ?? metric;
}

function parseOptionalLimit(raw: string): number | null | "invalid" {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 1) return "invalid";
  return Math.round(parsed);
}

function parsePositiveInt(raw: string, min: number, max: number): number | "invalid" {
  const trimmed = raw.trim();
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < min || parsed > max) {
    return "invalid";
  }
  return parsed;
}

function BreakdownSummaryTile({
  label,
  detail,
  breakdown,
}: {
  readonly label: string;
  readonly detail?: string;
  readonly breakdown: SharedUsageBreakdown;
}) {
  return (
    <div className="min-w-0 rounded-lg border border-border/65 bg-background/50 px-2.5 py-2">
      <div className="flex items-baseline justify-between gap-2">
        <span className="truncate text-caption font-medium text-muted-foreground">{label}</span>
        <span className="shrink-0 text-xs font-semibold tabular-nums text-foreground">
          {formatWeighted(breakdown.weightedUsage)} wu
        </span>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-caption tabular-nums text-muted-foreground">
        <span>{formatCompactNumber(breakdown.modelCalls)} calls</span>
        <span>{formatCompactNumber(breakdown.uncachedInputTokens)} uncached</span>
        <span>{formatCompactNumber(breakdown.cachedInputTokens)} cached</span>
        <span>{formatCompactNumber(breakdown.outputTokens)} out</span>
      </div>
      {detail ? <p className="mt-1 text-caption text-muted-foreground">{detail}</p> : null}
      {breakdown.estimatedWeightedUsage > 0 ? (
        <p className="mt-1 text-caption text-amber-700 tabular-nums dark:text-amber-300">
          Est. fallback: {formatWeighted(breakdown.estimatedWeightedUsage)} wu (
          {formatCompactNumber(breakdown.estimatedInputTokens)} in /{" "}
          {formatCompactNumber(breakdown.estimatedOutputTokens)} out)
        </p>
      ) : null}
    </div>
  );
}

function HostUsageCard({
  host,
  onResetHost,
  resetting,
}: {
  readonly host: SharedHostUsageSummary;
  readonly onResetHost?: ((instanceId: ProviderInstanceId) => void) | undefined;
  readonly resetting: boolean;
}) {
  const providerTitle = providerDisplayLabel(undefined, host.provider);
  const overheadDetail = `Status prompts: ${host.sharedOverhead.statusPrompts} · Retries: ${host.sharedOverhead.retries} · Compactions: ${host.sharedOverhead.compactions}`;
  const hasEstimated =
    host.hostTotal.estimatedWeightedUsage > 0 ||
    host.hostTotal.estimatedInputTokens > 0 ||
    host.hostTotal.estimatedOutputTokens > 0;

  return (
    <article
      aria-label={`${providerTitle} (${host.instanceId}) shared usage`}
      className="min-w-0 rounded-xl border border-border/80 bg-background/40 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <h4 className="truncate text-body font-medium text-foreground">{providerTitle}</h4>
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-micro text-muted-foreground">
              {host.instanceId}
            </span>
            {host.model ? (
              <span className="max-w-full truncate rounded border border-border/60 px-1.5 py-0.5 text-micro text-muted-foreground">
                {host.model}
              </span>
            ) : null}
            {host.epoch > 0 ? (
              <span className="rounded border border-border/60 px-1.5 py-0.5 text-micro text-muted-foreground">
                Epoch {host.epoch + 1}
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 text-caption text-muted-foreground tabular-nums">
            {host.completedTasks} completed · {host.activeTasks} active · Rolling{" "}
            {host.window.windowMinutes}m window (next expiry {formatShortTime(host.window.resetsAt)}
            )
          </p>
        </div>
        {onResetHost ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={resetting}
            aria-label={`Reset shared usage for ${host.instanceId}`}
            className="h-7 shrink-0 px-2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11"
            onClick={() => onResetHost(host.instanceId)}
          >
            <RotateCcwIcon className="mr-1 size-3" aria-hidden />
            Reset
          </Button>
        ) : null}
      </div>

      {/* Observed metrics */}
      <div className="mt-2.5 grid grid-cols-2 gap-2 lg:grid-cols-4">
        <div className="min-w-0 rounded-md bg-muted/35 px-2 py-1.5">
          <div className="text-caption font-medium text-muted-foreground">Observed total</div>
          <div className="text-body font-semibold tabular-nums text-foreground">
            {formatWeighted(host.hostTotal.weightedUsage)} wu
          </div>
          <div className="text-caption tabular-nums text-muted-foreground">
            {formatCompactNumber(host.hostTotal.modelCalls)} model calls
          </div>
        </div>
        <div className="min-w-0 rounded-md bg-muted/35 px-2 py-1.5">
          <div className="text-caption font-medium text-muted-foreground">Per completed task</div>
          <div className="text-body font-semibold tabular-nums text-foreground">
            {host.weightedUsagePerCompletedTask !== null
              ? `${formatWeighted(host.weightedUsagePerCompletedTask)} wu`
              : "—"}
          </div>
          <div className="text-caption tabular-nums text-muted-foreground">
            Window: {formatWeighted(host.windowUsage.weightedUsage)} wu
          </div>
        </div>
        <div className="min-w-0 rounded-md bg-muted/35 px-2 py-1.5">
          <div className="text-caption font-medium text-muted-foreground">Observed input</div>
          <div className="text-body font-semibold tabular-nums text-foreground">
            {formatCompactNumber(host.hostTotal.uncachedInputTokens)} uncached
          </div>
          <div className="text-caption tabular-nums text-muted-foreground">
            {formatCompactNumber(host.hostTotal.cachedInputTokens)} cached ·{" "}
            {formatCompactNumber(host.hostTotal.cacheWriteTokens)} write
          </div>
        </div>
        <div className="min-w-0 rounded-md bg-muted/35 px-2 py-1.5">
          <div className="text-caption font-medium text-muted-foreground">Observed output</div>
          <div className="text-body font-semibold tabular-nums text-foreground">
            {formatCompactNumber(host.hostTotal.outputTokens)} tokens
          </div>
          <div className="text-caption tabular-nums text-muted-foreground">
            {host.hostTotal.reasoningTokens > 0
              ? `${formatCompactNumber(host.hostTotal.reasoningTokens)} reasoning`
              : "Direct provider counts"}
          </div>
        </div>
      </div>

      {/* Separate Estimated Fallback Banner */}
      {hasEstimated ? (
        <div
          className="mt-2 rounded-md border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-caption text-amber-800 dark:text-amber-200"
          aria-label={`Estimated fallback usage for ${host.instanceId}`}
        >
          <span className="font-semibold">Estimated fallback (separate from observed):</span>{" "}
          <span className="tabular-nums">
            {formatWeighted(host.hostTotal.estimatedWeightedUsage)} wu (
            {formatCompactNumber(host.hostTotal.estimatedInputTokens)} est. in /{" "}
            {formatCompactNumber(host.hostTotal.estimatedOutputTokens)} est. out
            {host.estimatedWeightedUsagePerCompletedTask !== null
              ? ` · ${formatWeighted(host.estimatedWeightedUsagePerCompletedTask)} wu/task`
              : ""}
            )
          </span>
        </div>
      ) : null}

      {/* Exact-once attribution partition: Tasks + Shared Overhead + Unattributable = Host Total */}
      <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-3">
        <BreakdownSummaryTile label="Attributed tasks" breakdown={host.attributedTasksTotal} />
        <BreakdownSummaryTile
          label="Shared overhead (once)"
          detail={overheadDetail}
          breakdown={host.sharedOverhead}
        />
        <BreakdownSummaryTile
          label="Unattributable"
          detail={
            host.unattributable.modelCalls === 0 &&
            host.unattributable.weightedUsage === 0 &&
            host.unattributable.estimatedWeightedUsage === 0
              ? "All recorded usage reconciled"
              : "Late or unmapped host events"
          }
          breakdown={host.unattributable}
        />
      </div>

      {host.unsupportedMetrics.length > 0 ? (
        <p className="mt-2 text-caption leading-relaxed text-muted-foreground">
          <span className="font-medium text-foreground/85">Not reported by provider:</span>{" "}
          {host.unsupportedMetrics.map(formatUnsupportedMetric).join("; ")}.
        </p>
      ) : null}
    </article>
  );
}

export interface SharedUsageViewProps {
  readonly snapshot: SharedUsageSnapshot | null;
  readonly budget: SharedUsageBudgetConfig;
  readonly loading?: boolean;
  readonly savingBudget?: boolean;
  readonly resetting?: boolean;
  readonly errorMessage?: string | null;
  readonly onRefresh?: () => void;
  readonly onReset?: (instanceId?: ProviderInstanceId) => void;
  readonly onSaveBudget?: (next: SharedUsageBudgetConfig) => void;
}

export function SharedUsageView({
  snapshot,
  budget,
  loading = false,
  savingBudget = false,
  resetting = false,
  errorMessage = null,
  onRefresh,
  onReset,
  onSaveBudget,
}: SharedUsageViewProps) {
  const idPrefix = useId();
  const [showTasks, setShowTasks] = useState(false);
  const [windowInput, setWindowInput] = useState(String(budget.windowMinutes));
  const [maxWeightedInput, setMaxWeightedInput] = useState(
    budget.maxWeightedUsage === null ? "" : String(budget.maxWeightedUsage),
  );
  const [maxCallsInput, setMaxCallsInput] = useState(
    budget.maxModelCalls === null ? "" : String(budget.maxModelCalls),
  );
  const [sustainedInput, setSustainedInput] = useState(String(budget.sustainedBreachesRequired));
  const [cooldownInput, setCooldownInput] = useState(String(budget.cooldownMinutes));
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    setWindowInput(String(budget.windowMinutes));
    setMaxWeightedInput(budget.maxWeightedUsage === null ? "" : String(budget.maxWeightedUsage));
    setMaxCallsInput(budget.maxModelCalls === null ? "" : String(budget.maxModelCalls));
    setSustainedInput(String(budget.sustainedBreachesRequired));
    setCooldownInput(String(budget.cooldownMinutes));
  }, [
    budget.cooldownMinutes,
    budget.maxModelCalls,
    budget.maxWeightedUsage,
    budget.sustainedBreachesRequired,
    budget.windowMinutes,
  ]);

  const handleToggleEnabled = (checked: boolean) => {
    setValidationError(null);
    onSaveBudget?.({
      ...budget,
      enabled: checked,
    });
  };

  const handleApplyBudget = () => {
    const windowMinutes = parsePositiveInt(windowInput, 5, 1_440);
    if (windowMinutes === "invalid") {
      setValidationError("Rolling window must be a whole number between 5 and 1,440 minutes.");
      return;
    }
    const maxWeightedUsage = parseOptionalLimit(maxWeightedInput);
    if (maxWeightedUsage === "invalid") {
      setValidationError("Weighted usage limit must be blank or at least 1.");
      return;
    }
    const maxModelCalls = parseOptionalLimit(maxCallsInput);
    if (maxModelCalls === "invalid") {
      setValidationError("Model calls limit must be blank or at least 1.");
      return;
    }
    const sustainedBreachesRequired = parsePositiveInt(sustainedInput, 1, 20);
    if (sustainedBreachesRequired === "invalid") {
      setValidationError("Sustained checks must be a whole number between 1 and 20.");
      return;
    }
    const cooldownMinutes = parsePositiveInt(cooldownInput, 1, 1_440);
    if (cooldownMinutes === "invalid") {
      setValidationError("Alert cooldown must be a whole number between 1 and 1,440 minutes.");
      return;
    }
    setValidationError(null);
    onSaveBudget?.({
      enabled: budget.enabled,
      windowMinutes,
      maxWeightedUsage,
      maxModelCalls,
      sustainedBreachesRequired,
      cooldownMinutes,
    });
  };

  const hosts = snapshot?.hosts ?? [];
  const recentTasks = snapshot?.recentTasks ?? [];
  const activeAlerts = budget.enabled ? (snapshot?.alerts ?? []) : [];

  return (
    <div className="mt-2.5 space-y-3">
      {/* Action bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 text-xs text-muted-foreground">
          {hosts.length > 0
            ? `Tracking ${hosts.length} shared ${hosts.length === 1 ? "host" : "hosts"} locally.`
            : loading
              ? "Loading shared-mode usage…"
              : "No shared-mode host turns recorded yet."}
        </p>
        <div className="flex flex-wrap items-center gap-1.5">
          {onRefresh ? (
            <Button
              size="xs"
              variant="outline"
              disabled={loading}
              className="h-7 px-2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11"
              onClick={onRefresh}
            >
              <RefreshCwIcon className="mr-1 size-3" aria-hidden />
              Refresh
            </Button>
          ) : null}
          {onReset && hosts.length > 0 ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={resetting}
              className="h-7 px-2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11"
              onClick={() => onReset(undefined)}
            >
              <RotateCcwIcon className="mr-1 size-3" aria-hidden />
              Reset all
            </Button>
          ) : null}
        </div>
      </div>

      {errorMessage ? (
        <p role="alert" className="text-xs text-destructive">
          {errorMessage}
        </p>
      ) : null}

      {/* Advisory Alerts */}
      <div role="status" aria-live="polite" className={cn(activeAlerts.length === 0 && "sr-only")}>
        {activeAlerts.length > 0 ? (
          <div className="space-y-2">
            {activeAlerts.slice(0, 4).map((alert) => (
              <div
                key={alert.alertId}
                className="flex items-start gap-2 rounded-lg border border-amber-500/45 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-100"
              >
                <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="font-medium">
                    Sustained shared usage alert · {providerDisplayLabel(undefined, alert.provider)}{" "}
                    ({alert.instanceId})
                  </div>
                  <p className="text-caption leading-snug">{alert.advisoryNote}</p>
                  <p className="text-caption text-amber-800/90 dark:text-amber-200/85">
                    Cooldown active until {formatShortTime(alert.cooldownUntil)} to avoid alert
                    storms.
                  </p>
                </div>
              </div>
            ))}
          </div>
        ) : null}
      </div>

      {/* Per-host summaries */}
      {hosts.length > 0 ? (
        <div className="space-y-2.5">
          {hosts.map((host) => (
            <HostUsageCard
              key={host.instanceId}
              host={host}
              resetting={resetting}
              onResetHost={onReset ? (id) => onReset(id) : undefined}
            />
          ))}
        </div>
      ) : null}

      {/* Recent tasks collapsible */}
      {recentTasks.length > 0 ? (
        <div className="rounded-xl border border-border/75 bg-background/30">
          <button
            type="button"
            aria-expanded={showTasks}
            className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-foreground hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-ring"
            onClick={() => setShowTasks((prev) => !prev)}
          >
            <span>Recent attributed tasks ({recentTasks.length})</span>
            <ChevronDownIcon
              className={cn(
                "size-3.5 text-muted-foreground transition-transform",
                showTasks && "rotate-180",
              )}
              aria-hidden
            />
          </button>
          {showTasks ? (
            <div className="overflow-x-auto border-t border-border/60 px-3 py-2">
              <table className="w-full border-collapse text-caption">
                <thead>
                  <tr
                    className={cn(
                      TABLE_HEAD_CLASS,
                      "border-b border-border/60 text-left text-muted-foreground",
                    )}
                  >
                    <th className="py-1 pr-1.5 sm:pr-2 font-medium">Task</th>
                    <th className="py-1 pr-1.5 sm:pr-2 font-medium">Host</th>
                    <th className="py-1 pr-1.5 sm:pr-2 font-medium">Status</th>
                    <th className="py-1 pr-1.5 sm:pr-2 text-right font-medium">Calls</th>
                    <th className="py-1 text-right font-medium">Usage</th>
                  </tr>
                </thead>
                <tbody>
                  {recentTasks.slice(0, 12).map((task) => (
                    <tr key={task.taskKey} className="border-b border-border/40 last:border-0">
                      <td className="py-1.5 pr-1.5 sm:pr-2 font-mono text-caption text-foreground">
                        {task.chatId.slice(-10)}
                      </td>
                      <td className="py-1.5 pr-1.5 sm:pr-2 text-muted-foreground">
                        {task.hostInstanceId}
                      </td>
                      <td className="py-1.5 pr-1.5 sm:pr-2 capitalize text-muted-foreground">
                        {task.status}
                      </td>
                      <td className="py-1.5 pr-1.5 sm:pr-2 text-right tabular-nums text-muted-foreground">
                        {task.usage.modelCalls}
                      </td>
                      <td className="py-1.5 text-right tabular-nums text-foreground">
                        {task.usage.weightedUsage > 0
                          ? `${formatWeighted(task.usage.weightedUsage)}\u00a0wu`
                          : task.usage.estimatedWeightedUsage > 0
                            ? `${formatWeighted(task.usage.estimatedWeightedUsage)}\u00a0wu (est.)`
                            : "0\u00a0wu"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Optional advisory budget controls */}
      <section
        aria-label="Optional shared usage budget alerts"
        className="rounded-xl border border-border/80 bg-background/40 p-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 flex-1">
            <h4 className="text-body font-medium text-foreground">
              Optional budget alerts (advisory only)
            </h4>
            <p className="mt-0.5 text-caption text-muted-foreground">
              {budget.enabled
                ? "Notifies on sustained window breaches with a cooldown. Never changes selected models, concurrency, approvals, or running work."
                : "Budget alerts are off by default. Turn on to receive advisory alerts when sustained shared usage crosses your chosen limits."}
            </p>
          </div>
          <Switch
            aria-label="Enable sustained-usage budget alerts"
            checked={budget.enabled}
            disabled={savingBudget}
            onCheckedChange={(checked) => handleToggleEnabled(Boolean(checked))}
          />
        </div>

        {budget.enabled ? (
          <div className="mt-3 space-y-2.5 border-t border-border/60 pt-2.5">
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
              <label className="block space-y-1" htmlFor={`${idPrefix}-window`}>
                <span className="text-caption font-medium text-muted-foreground">
                  Rolling window (min)
                </span>
                <input
                  id={`${idPrefix}-window`}
                  type="number"
                  min={5}
                  max={1440}
                  step={5}
                  value={windowInput}
                  disabled={savingBudget}
                  onChange={(e) => setWindowInput(e.target.value)}
                  className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs tabular-nums text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                />
              </label>

              <label className="block space-y-1" htmlFor={`${idPrefix}-weighted`}>
                <span className="text-caption font-medium text-muted-foreground">
                  Max weighted usage (optional)
                </span>
                <input
                  id={`${idPrefix}-weighted`}
                  type="number"
                  min={1}
                  placeholder="Off"
                  value={maxWeightedInput}
                  disabled={savingBudget}
                  onChange={(e) => setMaxWeightedInput(e.target.value)}
                  className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs tabular-nums text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                />
              </label>

              <label className="block space-y-1" htmlFor={`${idPrefix}-calls`}>
                <span className="text-caption font-medium text-muted-foreground">
                  Max model calls (optional)
                </span>
                <input
                  id={`${idPrefix}-calls`}
                  type="number"
                  min={1}
                  placeholder="Off"
                  value={maxCallsInput}
                  disabled={savingBudget}
                  onChange={(e) => setMaxCallsInput(e.target.value)}
                  className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs tabular-nums text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                />
              </label>

              <label className="block space-y-1" htmlFor={`${idPrefix}-sustained`}>
                <span className="text-caption font-medium text-muted-foreground">
                  Sustained checks required
                </span>
                <input
                  id={`${idPrefix}-sustained`}
                  type="number"
                  min={1}
                  max={20}
                  value={sustainedInput}
                  disabled={savingBudget}
                  onChange={(e) => setSustainedInput(e.target.value)}
                  className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs tabular-nums text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                />
              </label>

              <label className="block space-y-1" htmlFor={`${idPrefix}-cooldown`}>
                <span className="text-caption font-medium text-muted-foreground">
                  Alert cooldown (min)
                </span>
                <input
                  id={`${idPrefix}-cooldown`}
                  type="number"
                  min={1}
                  max={1440}
                  value={cooldownInput}
                  disabled={savingBudget}
                  onChange={(e) => setCooldownInput(e.target.value)}
                  className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs tabular-nums text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                />
              </label>
            </div>

            {validationError ? (
              <p role="alert" className="text-xs text-destructive">
                {validationError}
              </p>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-caption text-muted-foreground">
                Alerts require {budget.sustainedBreachesRequired} consecutive checks above limit and
                pause for {budget.cooldownMinutes}m after firing.
              </p>
              <Button
                size="xs"
                variant="default"
                disabled={savingBudget}
                className="h-7 px-2.5 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11"
                onClick={handleApplyBudget}
              >
                {savingBudget ? "Saving…" : "Save budget"}
              </Button>
            </div>
          </div>
        ) : null}
      </section>

      {/* Units, resets & subscription quota disclaimer */}
      <div className="space-y-1 rounded-lg bg-muted/25 px-3 py-2 text-caption leading-relaxed text-muted-foreground">
        <p>
          <span className="font-medium text-foreground/85">Units &amp; window:</span>{" "}
          {snapshot?.unitExplanation ??
            "Weighted usage combines observed tokens using fixed deterministic weights: 1.0× uncached input + 1.25× cache write + 0.1× cached input + 4.0× output. Fallback estimates (from byte length when a provider omits token counts) are reported separately and never added to observed token totals."}{" "}
          Counts use a rolling {budget.windowMinutes}-minute window for budget checks and retain
          cumulative host totals until you click Reset.
        </p>
        <p>
          <span className="font-medium text-foreground/85">Subscription quota note:</span>{" "}
          {snapshot?.subscriptionQuotaDisclaimer ??
            "Token counts and weighted usage measure shared-host workload volume only. They never infer or replace provider subscription quota percentages or billing statements."}
        </p>
      </div>
    </div>
  );
}

export function SharedUsageRow() {
  const { chatMode, sharedBackend } = usePrimarySettings();
  const update = useUpdatePrimarySettings();
  const primaryEnvironment = usePrimaryEnvironment();
  const environmentId = primaryEnvironment?.environmentId ?? null;
  const query = useEnvironmentQuery(
    environmentId !== null ? serverEnvironment.sharedUsage({ environmentId, input: {} }) : null,
  );
  const resetUsage = useAtomCommand(serverEnvironment.resetSharedUsage, {
    reportFailure: false,
  });

  const [replied, setReplied] = useState<SharedUsageSnapshot | null>(null);
  const [savingBudget, setSavingBudget] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const queried = query.data;
  useEffect(() => {
    setReplied(null);
  }, [queried]);

  const snapshot = replied ?? queried;
  const budget = sharedBackend.usageBudget ?? DEFAULT_SHARED_USAGE_BUDGET_CONFIG;
  const shouldShow =
    chatMode === "shared-backend" || (snapshot !== null && snapshot.hosts.length > 0);
  if (!shouldShow) return null;

  const handleSaveBudget = async (next: SharedUsageBudgetConfig) => {
    if (savingBudget) return;
    setErrorMessage(null);
    setSavingBudget(true);
    try {
      const patch: ServerSettingsPatch = {
        sharedBackend: {
          usageBudget: next,
        },
      };
      const ok = await update(patch);
      if (ok === false) {
        setErrorMessage("Couldn’t save budget settings. Check your connection and try again.");
      } else {
        query.refresh();
      }
    } catch {
      setErrorMessage("Couldn’t save budget settings. Check your connection and try again.");
    } finally {
      setSavingBudget(false);
    }
  };

  const handleReset = async (instanceId?: ProviderInstanceId) => {
    if (environmentId === null || resetting) return;
    setErrorMessage(null);
    setResetting(true);
    const result = await resetUsage({
      environmentId,
      input: instanceId ? { instanceId } : {},
    });
    setResetting(false);
    if (result._tag === "Success") {
      setReplied(result.value);
      query.refresh();
    } else {
      setErrorMessage("Couldn’t reset shared usage counters.");
    }
  };

  return (
    <SettingsRow
      id="setting-general-shared-usage"
      title="Shared Mode Usage & Budgets"
      description="Auditable breakdown of shared-host model calls, tokens, and monitoring/recovery overhead per host and task, with optional advisory budget alerts."
    >
      <SharedUsageView
        snapshot={snapshot}
        budget={budget}
        loading={query.isPending}
        savingBudget={savingBudget}
        resetting={resetting}
        errorMessage={errorMessage}
        onRefresh={() => query.refresh()}
        onReset={(instanceId) => void handleReset(instanceId)}
        onSaveBudget={(next) => void handleSaveBudget(next)}
      />
    </SettingsRow>
  );
}
