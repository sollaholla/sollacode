import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentAuthorizationError,
  type GlobalStandingRulesNativeFileStatus,
  type GlobalStandingRulesStatus,
  type NativeGlobalRulesSource,
} from "@t3tools/contracts";
import {
  MAX_GLOBAL_STANDING_RULES_BYTES,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { DownloadIcon, RefreshCwIcon, Trash2Icon } from "lucide-react";
import { useId, useRef, useState, type FormEvent } from "react";

import { usePrimarySettings } from "../../../hooks/useSettings";
import { cn } from "../../../lib/utils";
import { useServerConfigs } from "../../../state/entities";
import { usePrimaryEnvironment } from "../../../state/environments";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { confirmInApp } from "../../ui/appConfirm";
import { Button } from "../../ui/button";
import { Textarea } from "../../ui/textarea";
import { SettingsRow, SettingsSection } from "../settingsLayout";

const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const utf8Encoder = new TextEncoder();

const NO_ACCESS_MESSAGE =
  "This device can’t view or change global standing rules. That needs terminal access to this computer.";

export const NATIVE_GLOBAL_RULES_SOURCE_META: Readonly<
  Record<NativeGlobalRulesSource, { readonly label: string; readonly shortProvider: string }>
> = {
  claudeAgent: { label: "Claude (CLAUDE.md)", shortProvider: "Claude" },
  codex: { label: "Codex (AGENTS.md)", shortProvider: "Codex" },
  antigravity: { label: "Antigravity (GEMINI.md)", shortProvider: "Antigravity" },
};

const selectGlobalStandingRules = (settings: Pick<ServerSettings, "globalStandingRules">): string =>
  settings.globalStandingRules;

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

export function formatKiB(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kib = bytes / 1024;
  return `${kib >= 10 ? kib.toFixed(1) : kib.toFixed(2)} KiB`;
}

export function describeNativeFilesSummary(
  status: Extract<GlobalStandingRulesStatus, { state: "ready" }>,
  hasConfiguredRules: boolean,
): string {
  if (hasConfiguredRules) {
    return "Solla applies your saved rules once per session across every provider. Native CLI files on this computer are read-only and never modified.";
  }
  const hasDiffers = status.files.some((file) => file.differsFromOthers);
  if (hasDiffers) {
    return "Native global rule files differ across providers. Import one below to keep every provider aligned.";
  }
  const hasAnyPresent = status.files.some((file) => file.state === "present");
  if (!hasAnyPresent) {
    return "No native global rule files were found on this computer. Add rules below to share them across every provider.";
  }
  if (status.hasDrift && status.activeFallbackSource !== null) {
    const fallbackLabel = NATIVE_GLOBAL_RULES_SOURCE_META[status.activeFallbackSource].label;
    return `Some providers are missing a native global rules file. Solla automatically shares ${fallbackLabel} read-only with providers without their own file, or you can import it below.`;
  }
  return "Native global rule files match across Claude, Codex, and Antigravity.";
}

function nativeFileStateLabel(state: GlobalStandingRulesNativeFileStatus["state"]): string {
  switch (state) {
    case "present":
      return "Present";
    case "empty":
      return "Empty";
    case "missing":
      return "Missing";
    case "unreadable":
      return "Unreadable";
  }
}

function nativeFileStateClassName(state: GlobalStandingRulesNativeFileStatus["state"]): string {
  switch (state) {
    case "present":
      return "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
    case "empty":
      return "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300";
    case "missing":
      return "border-border bg-muted/50 text-muted-foreground";
    case "unreadable":
      return "border-destructive/30 bg-destructive/10 text-destructive";
  }
}

export function GlobalStandingRulesSection() {
  const liveRules = usePrimarySettings(selectGlobalStandingRules);
  const environmentId = usePrimaryEnvironment()?.environmentId ?? null;
  const serverConfigs = useServerConfigs();
  const serverConfig = environmentId !== null ? serverConfigs.get(environmentId) : undefined;
  const supported =
    environmentId !== null && serverConfig?.environment.capabilities.globalStandingRules === true;

  const statusQuery = useEnvironmentQuery(
    supported ? serverEnvironment.globalStandingRulesStatus({ environmentId, input: {} }) : null,
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const importRules = useAtomCommand(serverEnvironment.importGlobalStandingRules, {
    reportFailure: false,
  });

  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<"save" | "clear" | NativeGlobalRulesSource | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const busyRef = useRef(false);

  // Keep the last acknowledged save visible until the live settings stream catches up.
  const [seenLive, setSeenLive] = useState(liveRules);
  const [receipt, setReceipt] = useState<string | null>(null);
  if (seenLive !== liveRules) {
    setSeenLive(liveRules);
    setReceipt(null);
  }
  const savedRules = receipt ?? liveRules;

  if (!supported) {
    return null;
  }

  const noAccess = statusQuery.data?.state === "noAccess";
  const currentValue = draft ?? savedRules;
  const trimmedCurrent = currentValue.trim();
  const charCount = trimmedCurrent.length;
  const byteLength = utf8ByteLength(trimmedCurrent);
  const isOverLimit = byteLength > MAX_GLOBAL_STANDING_RULES_BYTES;
  const hasUnsavedChanges = trimmedCurrent !== savedRules;
  const hasAnythingToClear = savedRules.length > 0 || currentValue.length > 0;
  const locked = busyAction !== null || noAccess;

  async function persistRules(
    nextRules: string,
    action: "save" | "clear" | NativeGlobalRulesSource,
    successMessage: string,
  ): Promise<boolean> {
    if (busyRef.current || environmentId === null) return false;
    busyRef.current = true;
    setBusyAction(action);
    setError(null);
    setFeedback(null);
    const patch: ServerSettingsPatch = { globalStandingRules: nextRules };
    const result = await updateSettings({ environmentId, input: { patch } });
    busyRef.current = false;
    setBusyAction(null);
    if (result._tag === "Success") {
      setReceipt(result.value.globalStandingRules);
      setDraft(null);
      setFeedback(successMessage);
      return true;
    }
    if (isAtomCommandInterrupted(result)) return false;
    const failure = squashAtomCommandFailure(result);
    setError(
      isAuthorizationError(failure)
        ? NO_ACCESS_MESSAGE
        : failure instanceof Error && failure.message
          ? failure.message
          : "Could not save global standing rules.",
    );
    return false;
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!hasUnsavedChanges || locked) return;
    if (isOverLimit) {
      setError(
        `Global standing rules exceed the 16 KiB limit (${formatKiB(byteLength)} / 16 KiB). Shorten the rules before saving.`,
      );
      return;
    }
    await persistRules(
      trimmedCurrent,
      "save",
      trimmedCurrent.length > 0
        ? "Saved global standing rules. New and active sessions pick them up automatically on the next turn."
        : "Cleared global standing rules.",
    );
  }

  async function handleClear() {
    if (locked || !hasAnythingToClear) return;
    if (savedRules.length === 0) {
      setDraft(null);
      setError(null);
      setFeedback(null);
      return;
    }
    await persistRules(
      "",
      "clear",
      "Cleared global standing rules. Providers now use their native files or automatic read-only fallback.",
    );
  }

  async function handleImport(source: NativeGlobalRulesSource) {
    if (busyRef.current || environmentId === null || noAccess) return;
    // Nothing can undo an import. Saved rules count even when the editor has been emptied.
    if (savedRules.length > 0 || trimmedCurrent.length > 0) {
      const confirmed = await confirmInApp(
        `Replace the current rules with ${NATIVE_GLOBAL_RULES_SOURCE_META[source].label}? Anything saved or typed here will be lost.`,
        { confirmLabel: "Replace" },
      );
      if (!confirmed || busyRef.current) return;
    }
    busyRef.current = true;
    setBusyAction(source);
    setError(null);
    setFeedback(null);

    const importResult = await importRules({ environmentId, input: { source } });
    if (importResult._tag === "Failure") {
      busyRef.current = false;
      setBusyAction(null);
      if (isAtomCommandInterrupted(importResult)) return;
      const failure = squashAtomCommandFailure(importResult);
      setError(
        isAuthorizationError(failure)
          ? NO_ACCESS_MESSAGE
          : failure instanceof Error && failure.message
            ? failure.message
            : `Could not import from ${NATIVE_GLOBAL_RULES_SOURCE_META[source].label}.`,
      );
      return;
    }

    const imported = importResult.value;
    const saveResult = await updateSettings({
      environmentId,
      input: { patch: { globalStandingRules: imported.content } },
    });
    busyRef.current = false;
    setBusyAction(null);

    if (saveResult._tag === "Success") {
      setReceipt(saveResult.value.globalStandingRules);
      setDraft(null);
      const label = NATIVE_GLOBAL_RULES_SOURCE_META[source].label;
      setFeedback(
        imported.truncated
          ? `Imported from ${label} and truncated to 16 KiB (from ${imported.originalByteLength.toLocaleString("en-US")} bytes).`
          : `Imported from ${label}.`,
      );
      return;
    }
    if (isAtomCommandInterrupted(saveResult)) return;
    const failure = squashAtomCommandFailure(saveResult);
    setError(
      isAuthorizationError(failure)
        ? NO_ACCESS_MESSAGE
        : failure instanceof Error && failure.message
          ? failure.message
          : "Could not save imported global standing rules.",
    );
  }

  const readyStatus = statusQuery.data?.state === "ready" ? statusQuery.data : null;

  return (
    <SettingsSection title="Global standing rules">
      <SettingsRow
        title="Global standing rules"
        description="Shared user-level instructions delivered once per session across every coding provider (Claude, Codex, Antigravity, Cursor, Grok, OpenCode, Kimi, Muse, Deep Code). Leave empty to keep Claude and Codex on their native files while Solla shares a read-only fallback with providers without one."
      >
        <form
          aria-label="Global standing rules"
          className="mt-2.5 space-y-3"
          onSubmit={(event) => void handleSubmit(event)}
        >
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <label htmlFor={`${id}-editor`} className="text-xs font-medium text-muted-foreground">
                Standing rules
              </label>
              <span
                id={`${id}-count`}
                className={cn(
                  "text-xs tabular-nums",
                  isOverLimit ? "font-medium text-destructive" : "text-muted-foreground",
                )}
              >
                {charCount.toLocaleString("en-US")} chars · {formatKiB(byteLength)} / 16 KiB
              </span>
            </div>
            <Textarea
              id={`${id}-editor`}
              size="sm"
              rows={6}
              textareaClassName="max-h-72 overflow-y-auto font-mono text-xs leading-relaxed"
              value={currentValue}
              readOnly={busyAction !== null}
              disabled={noAccess}
              placeholder="Optional standing rules applied once per session across all providers. Never written into repository files."
              aria-invalid={isOverLimit || error !== null || undefined}
              aria-describedby={`${id}-count ${id}-error ${id}-feedback`}
              onChange={(event) => {
                setDraft(event.target.value);
                setError(null);
                setFeedback(null);
              }}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="submit"
                size="xs"
                disabled={locked || !hasUnsavedChanges || isOverLimit}
              >
                {busyAction === "save" ? "Saving…" : "Save"}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={locked || !hasUnsavedChanges}
                onClick={() => {
                  setDraft(null);
                  setError(null);
                  setFeedback(null);
                }}
              >
                Cancel
              </Button>
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={locked || !hasAnythingToClear}
              onClick={() => void handleClear()}
            >
              <Trash2Icon className="size-3" />
              {busyAction === "clear" ? "Clearing…" : "Clear"}
            </Button>
          </div>

          {error !== null ? (
            <p id={`${id}-error`} role="alert" className="text-xs text-destructive wrap-anywhere">
              {error}
            </p>
          ) : (
            <span id={`${id}-error`} className="sr-only" />
          )}

          {feedback !== null ? (
            <p
              id={`${id}-feedback`}
              role="status"
              className="text-xs text-muted-foreground wrap-anywhere"
            >
              {feedback}
            </p>
          ) : (
            <span id={`${id}-feedback`} className="sr-only" />
          )}
        </form>

        <div className="mt-3.5 rounded-lg border border-border/70 bg-muted/20 p-2.5 sm:p-3">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 space-y-0.5">
              <p className="text-xs font-medium text-foreground">Native global rule files</p>
              <p
                role="status"
                className="text-xs leading-relaxed text-muted-foreground wrap-anywhere"
              >
                {noAccess
                  ? NO_ACCESS_MESSAGE
                  : statusQuery.error !== null
                    ? "Could not inspect native global rule files on this computer."
                    : readyStatus === null
                      ? "Checking native global rule files…"
                      : describeNativeFilesSummary(readyStatus, savedRules.length > 0)}
              </p>
            </div>
            {!noAccess ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="Refresh native global rule files"
                disabled={statusQuery.isPending}
                onClick={statusQuery.refresh}
              >
                <RefreshCwIcon className={cn("size-3", statusQuery.isPending && "animate-spin")} />
              </Button>
            ) : null}
          </div>

          {readyStatus !== null && readyStatus.files.length > 0 ? (
            <ul className="mt-2.5 divide-y divide-border/60 border-t border-border/60">
              {readyStatus.files.map((file) => {
                const meta = NATIVE_GLOBAL_RULES_SOURCE_META[file.source];
                const isActiveFallback =
                  savedRules.length === 0 && readyStatus.activeFallbackSource === file.source;
                const isImporting = busyAction === file.source;
                return (
                  <li
                    key={file.source}
                    className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 py-2 first:pt-2 last:pb-0"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="text-xs font-medium text-foreground">{meta.label}</span>
                      <span
                        className={cn(
                          "inline-flex items-center rounded-md border px-1.5 py-0.5 text-caption leading-4 font-medium",
                          nativeFileStateClassName(file.state),
                        )}
                      >
                        {nativeFileStateLabel(file.state)}
                      </span>
                      {file.state === "present" ? (
                        <span className="text-caption tabular-nums text-muted-foreground">
                          {formatKiB(file.byteLength)}
                        </span>
                      ) : null}
                      {file.differsFromOthers ? (
                        <span className="inline-flex items-center rounded-md border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-caption leading-4 font-medium text-amber-700 dark:text-amber-300">
                          Differs
                        </span>
                      ) : null}
                      {file.truncated ? (
                        <span className="inline-flex items-center rounded-md border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-caption leading-4 font-medium text-amber-700 dark:text-amber-300">
                          Over 16 KiB
                        </span>
                      ) : null}
                      {isActiveFallback ? (
                        <span className="inline-flex items-center rounded-md border border-border bg-background/80 px-1.5 py-0.5 text-caption leading-4 font-medium text-muted-foreground">
                          Active fallback
                        </span>
                      ) : null}
                    </div>
                    {file.state === "present" ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={locked}
                        onClick={() => void handleImport(file.source)}
                      >
                        <DownloadIcon className="size-3" />
                        {isImporting ? "Importing…" : `Import from ${meta.shortProvider}`}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}
