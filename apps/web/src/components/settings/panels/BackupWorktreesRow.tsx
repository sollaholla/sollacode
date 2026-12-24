import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { EnvironmentAuthorizationError, type BackupWorktreesStatus } from "@t3tools/contracts";
import {
  DEFAULT_BACKUP_WORKTREES_BELOW_GB,
  DEFAULT_SERVER_SETTINGS,
  MAX_BACKUP_WORKTREES_BELOW_GB,
  MIN_BACKUP_WORKTREES_BELOW_GB,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { formatBytes } from "@t3tools/shared/formatBytes";
import * as Schema from "effect/Schema";
import { RefreshCwIcon } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { usePrimarySettings } from "../../../hooks/useSettings";
import { cn } from "../../../lib/utils";
import { useServerConfigs } from "../../../state/entities";
import { usePrimaryEnvironment } from "../../../state/environments";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Switch } from "../../ui/switch";
import { RedactedInlineText } from "../RedactedSensitiveText";
import { SettingResetButton, SettingsRow } from "../settingsLayout";

const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const NO_ACCESS =
  "This device can’t see or change the backup folder. That needs terminal access to this computer.";

type BackupSettings = Pick<
  ServerSettings,
  "backupWorktreesDir" | "backupWorktreesEnabled" | "backupWorktreesBelowGb"
>;
const backupSettingsOf = (settings: BackupSettings): BackupSettings => ({
  backupWorktreesDir: settings.backupWorktreesDir,
  backupWorktreesEnabled: settings.backupWorktreesEnabled,
  backupWorktreesBelowGb: settings.backupWorktreesBelowGb,
});
const DEFAULTS = backupSettingsOf(DEFAULT_SERVER_SETTINGS);
const sameSettings = (a: BackupSettings, b: BackupSettings) =>
  a.backupWorktreesDir === b.backupWorktreesDir &&
  a.backupWorktreesEnabled === b.backupWorktreesEnabled &&
  a.backupWorktreesBelowGb === b.backupWorktreesBelowGb;

/** Reads the free-space field: `null` for empty, `undefined` when it is not a usable number. */
export function parseBelowGb(draft: string): number | null | undefined {
  const text = draft.trim();
  if (text === "") return null;
  if (!/^\d{1,9}$/u.test(text)) return undefined;
  const value = Number(text);
  return value >= MIN_BACKUP_WORKTREES_BELOW_GB && value <= MAX_BACKUP_WORKTREES_BELOW_GB
    ? value
    : undefined;
}

/** The folder's state in one line. Nothing to say while no folder is set. */
export function describeBackupStatus(
  status: BackupWorktreesStatus,
  enabled: boolean,
): string | null {
  if (status.state === "notSet") return null;
  if (status.state === "noAccess") return NO_ACCESS;
  const stays = enabled ? " New worktrees stay on this computer’s drive until it’s back." : "";
  const text = {
    ready: () =>
      status.state === "ready" && status.freeBytes !== null
        ? `Connected, ${formatBytes(status.freeBytes)} free.`
        : "Connected.",
    notConnected: () => `Drive not connected.${stays}`,
    missing: () => "Folder not found. Check that its drive is connected.",
    unusable: () => `Can’t be used. ${status.state === "unusable" ? status.reason : ""}`,
  }[status.state]();
  return enabled ? text : `Switched off. ${text}`;
}

/**
 * The app-wide backup folder for Vibe worktrees: where it is, when it is used,
 * and whether it can be used now. The folder and number are saved with a
 * button, not on blur: the server checks the folder and creates it.
 */
export function BackupWorktreesRow() {
  const live = usePrimarySettings(backupSettingsOf);
  const environmentId = usePrimaryEnvironment()?.environmentId ?? null;
  const serverConfigs = useServerConfigs();
  /** An older server would drop everything but the folder without saying so. */
  const supported =
    environmentId !== null &&
    serverConfigs.get(environmentId)?.environment.capabilities.backupWorktreesControls === true;
  const query = useEnvironmentQuery(
    supported ? serverEnvironment.backupWorktreesStatus({ environmentId, input: {} }) : null,
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });

  const id = useId();
  const [folderDraft, setFolderDraft] = useState<string | null>(null);
  const [belowDraft, setBelowDraft] = useState<string | null>(null);
  const [error, setError] = useState<{ field: "folder" | "below" | null; text: string } | null>(
    null,
  );
  const [saving, setSaving] = useState<ServerSettingsPatch | null>(null);
  const busy = useRef(false);

  // The save response can arrive before the settings stream catches up.
  const [seen, setSeen] = useState(live);
  const [receipt, setReceipt] = useState<BackupSettings | null>(null);
  if (!sameSettings(seen, live)) {
    setSeen(live);
    setReceipt(null);
  }
  const saved = receipt ?? live;

  const refreshStatus = query.refresh;
  const savedFolder = saved.backupWorktreesDir;
  // An answer belongs to the folder that was saved when it came in.
  const [answer, setAnswer] = useState({ status: query.data, folder: savedFolder });
  if (answer.status !== query.data) setAnswer({ status: query.data, folder: savedFolder });
  const askedFor = useRef(savedFolder);
  useEffect(() => {
    if (askedFor.current === savedFolder) return;
    askedFor.current = savedFolder;
    refreshStatus();
  }, [savedFolder, refreshStatus]);

  const noAccess = query.data?.state === "noAccess";
  const enabled = saving?.backupWorktreesEnabled ?? saved.backupWorktreesEnabled;
  const savedBelow =
    saved.backupWorktreesBelowGb === null ? "" : String(saved.backupWorktreesBelowGb);
  const folder = folderDraft ?? savedFolder;
  const below = belowDraft ?? savedBelow;
  const folderChanged = folder.trim() !== savedFolder;
  const belowChanged = below.trim() !== savedBelow;
  const changed = folderChanged || belowChanged;

  function discard() {
    setFolderDraft(null);
    setBelowDraft(null);
    setError(null);
  }

  async function save(patch: ServerSettingsPatch): Promise<boolean> {
    if (busy.current || environmentId === null) return false;
    busy.current = true;
    setSaving(patch);
    setError(null);
    const result = await updateSettings({ environmentId, input: { patch } });
    busy.current = false;
    setSaving(null);
    if (result._tag === "Success") {
      setReceipt(backupSettingsOf(result.value));
      return true;
    }
    if (isAtomCommandInterrupted(result)) return false;
    const failure = squashAtomCommandFailure(result);
    setError({
      field: patch.backupWorktreesDir ? "folder" : null,
      text: isAuthorizationError(failure)
        ? NO_ACCESS
        : failure instanceof Error && failure.message
          ? failure.message
          : "Could not save the backup folder settings.",
    });
    return false;
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!changed) return;
    const backupWorktreesBelowGb = parseBelowGb(below);
    if (backupWorktreesBelowGb === undefined) {
      setError({
        field: "below",
        text: `Enter a whole number of GB from ${MIN_BACKUP_WORKTREES_BELOW_GB} to ${MAX_BACKUP_WORKTREES_BELOW_GB}, or leave it empty for ${DEFAULT_BACKUP_WORKTREES_BELOW_GB}.`,
      });
      return;
    }
    const accepted = await save({
      ...(folderChanged ? { backupWorktreesDir: folder.trim() } : {}),
      ...(belowChanged ? { backupWorktreesBelowGb } : {}),
    });
    if (accepted) discard();
  }

  const statusText =
    savedFolder === "" && !noAccess
      ? null
      : query.error !== null
        ? "Could not check the folder."
        : answer.status === null || answer.folder !== savedFolder
          ? "Checking the folder…"
          : describeBackupStatus(answer.status, enabled);
  const locked = saving !== null || noAccess;

  return (
    <SettingsRow
      title="Backup worktrees folder"
      description="A folder on another drive for new Vibe worktrees when this computer is low on space. The drive must be formatted as APFS, ext4 or NTFS, not ExFAT or FAT32. Switching this off or changing the folder leaves existing worktrees where they are."
      resetAction={
        !noAccess && !sameSettings(saved, DEFAULTS) ? (
          <SettingResetButton
            label="backup worktrees folder"
            onClick={() => {
              discard();
              void save(supported ? DEFAULTS : { backupWorktreesDir: DEFAULTS.backupWorktreesDir });
            }}
          />
        ) : null
      }
      control={
        supported ? (
          <Switch
            checked={enabled && savedFolder !== ""}
            disabled={noAccess || savedFolder === ""}
            onCheckedChange={(checked) => void save({ backupWorktreesEnabled: Boolean(checked) })}
            aria-label="Use the backup worktrees folder"
          />
        ) : null
      }
    >
      <form
        aria-label="Backup worktrees folder"
        className="mt-2.5 flex flex-wrap items-end gap-x-3 gap-y-2.5"
        onSubmit={(event) => void submit(event)}
      >
        <div className="flex min-w-0 flex-[1_1_16rem] flex-col gap-1">
          <label htmlFor={`${id}-folder`} className="text-xs text-muted-foreground">
            Folder
          </label>
          <Input
            id={`${id}-folder`}
            type="text"
            size="sm"
            value={folder}
            readOnly={saving !== null}
            disabled={noAccess}
            placeholder="/Volumes/ExternalSSD/solla-worktrees"
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            aria-invalid={error?.field === "folder" || undefined}
            aria-describedby={`${id}-error ${id}-status`}
            onChange={(event) => {
              setFolderDraft(event.target.value);
              setError(null);
            }}
          />
        </div>
        {supported ? (
          <div className="flex flex-col gap-1">
            <label htmlFor={`${id}-below`} className="text-xs text-muted-foreground">
              Use when free space is below
            </label>
            <div className="flex items-center gap-2">
              <Input
                id={`${id}-below`}
                type="text"
                inputMode="numeric"
                size="sm"
                className="w-20"
                inputClassName="tabular-nums"
                value={below}
                readOnly={saving !== null}
                disabled={noAccess}
                placeholder={String(DEFAULT_BACKUP_WORKTREES_BELOW_GB)}
                autoComplete="off"
                aria-invalid={error?.field === "below" || undefined}
                aria-describedby={`${id}-unit ${id}-error ${id}-below-help`}
                onChange={(event) => {
                  setBelowDraft(event.target.value);
                  setError(null);
                }}
              />
              <span id={`${id}-unit`} className="text-xs text-muted-foreground">
                GB
              </span>
            </div>
          </div>
        ) : null}
        {/* Always in place, so typing does not move the fields. */}
        <div className="flex items-center gap-1.5 max-sm:h-11 sm:h-7.5 pointer-coarse:h-11">
          <Button type="submit" size="xs" disabled={locked || !changed}>
            {saving !== null && changed ? "Saving…" : "Save"}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={locked || !changed}
            onClick={discard}
          >
            Cancel
          </Button>
        </div>
      </form>
      <p
        id={`${id}-error`}
        role="alert"
        className={cn("text-xs text-destructive wrap-anywhere", error && "pt-1.5")}
      >
        {error ? <RedactedInlineText text={error.text} /> : null}
      </p>
      {supported ? (
        <div className="flex min-h-7 flex-wrap items-center gap-x-1.5 pt-1.5 text-xs text-muted-foreground">
          <p id={`${id}-status`} role="status" className="min-w-0 wrap-anywhere">
            {statusText}
          </p>
          {statusText !== null && !noAccess ? (
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Check the backup folder again"
              disabled={query.isPending}
              onClick={refreshStatus}
            >
              <RefreshCwIcon className={cn("size-3", query.isPending && "animate-spin")} />
            </Button>
          ) : null}
        </div>
      ) : null}
      {supported ? (
        <p id={`${id}-below-help`} className="text-xs text-muted-foreground">
          Leave the number empty for {DEFAULT_BACKUP_WORKTREES_BELOW_GB} GB, or more on a board that
          keeps a lot of space free. A worktree that doesn’t fit on this computer always goes to the
          backup folder.
        </p>
      ) : null}
    </SettingsRow>
  );
}
