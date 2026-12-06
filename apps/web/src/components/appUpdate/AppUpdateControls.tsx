import { DownloadIcon, RotateCwIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import * as Schema from "effect/Schema";

import { isElectron } from "~/env";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { readLocalApi } from "~/localApi";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

import { SettingsRow } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { getAppUpdatePillView, getAppUpdateRowView, type AppUpdateAction } from "./AppUpdate.logic";

const DISMISSED_VERSION_KEY = "t3code:app-update-dismissed-version:v1";
const DismissedVersion = Schema.NullOr(Schema.String);

/** Only the desktop app on the host offers updates; a remote device can't install them. */
function useAppUpdate() {
  const environmentId = usePrimaryEnvironmentId();
  const { data: status } = useEnvironmentQuery(
    isElectron && environmentId !== null
      ? serverEnvironment.appUpdate({ environmentId, input: {} })
      : null,
  );
  const sendCommand = useAtomCommand(serverEnvironment.appUpdateCommand);

  const run = (action: AppUpdateAction) => {
    if (action === "open-release") {
      if (status?.release) void readLocalApi()?.shell.openExternal(status.release.releaseUrl);
      return;
    }
    if (environmentId !== null) void sendCommand({ environmentId, input: { action } });
  };

  return { status: status?.supported ? status : null, run };
}

export function SidebarAppUpdatePill() {
  const { status, run } = useAppUpdate();
  const [dismissedVersion, setDismissedVersion] = useLocalStorage(
    DISMISSED_VERSION_KEY,
    null,
    DismissedVersion,
  );
  const view = status ? getAppUpdatePillView(status, dismissedVersion) : null;
  if (status === null || view === null) return null;

  const Icon =
    view.tone === "error"
      ? TriangleAlertIcon
      : view.action === "open-release"
        ? DownloadIcon
        : RotateCwIcon;
  const toneClass =
    view.tone === "error" ? "bg-destructive/12 text-destructive" : "bg-primary/15 text-primary";
  const content = (
    <>
      <Icon className="size-3.5 shrink-0" />
      <span className="truncate tabular-nums">{view.label}</span>
    </>
  );

  return (
    <div
      className={`relative flex h-7 w-full items-center overflow-hidden rounded-lg text-xs font-medium ${toneClass}`}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            view.action === null ? (
              <div className="relative z-[1] flex h-full min-w-0 flex-1 items-center gap-2 px-2">
                {content}
              </div>
            ) : (
              <button
                type="button"
                className="relative z-[1] flex h-full min-w-0 flex-1 items-center gap-2 px-2 text-left"
                onClick={() => {
                  if (view.action !== null) run(view.action);
                }}
              >
                {content}
              </button>
            )
          }
        />
        <TooltipPopup side="top">{view.description}</TooltipPopup>
      </Tooltip>
      {view.closeAction !== null ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label="Hide this update"
                className="relative z-[1] mr-1 inline-flex size-6 shrink-0 items-center justify-center rounded-md opacity-70 pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setDismissedVersion(status.release?.version ?? null)}
              >
                <XIcon className="size-3.5" aria-hidden />
              </button>
            }
          />
          <TooltipPopup side="top">Later. It stays available in Settings.</TooltipPopup>
        </Tooltip>
      ) : null}
    </div>
  );
}

export function AppUpdateSettingsRow() {
  const { status, run } = useAppUpdate();
  if (status === null) return null;
  const view = getAppUpdateRowView(status);

  return (
    <SettingsRow
      id="setting-app-updates"
      title="App updates"
      description={view.description}
      control={
        view.actions.length === 0 ? undefined : (
          <div className="flex items-center gap-2">
            {view.actions.map((item) => (
              <Button
                key={item.action}
                size="xs"
                variant="outline"
                disabled={item.disabled}
                onClick={() => run(item.action)}
              >
                {item.label}
              </Button>
            ))}
          </div>
        )
      }
    />
  );
}
