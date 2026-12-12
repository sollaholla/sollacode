import {
  formatByteSize,
  type ProjectOverview,
} from "@t3tools/client-runtime/state/project-statistics";
import {
  createStorageBrowser,
  storageDetail,
  storageLimits,
  storageOptions,
  storagePageSize,
  storageReceipt,
  storageSummary,
  storageWarning,
} from "@t3tools/client-runtime/state/project-storage";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { FolderIcon, FileIcon, HardDriveIcon, ChevronRightIcon } from "lucide-react";
import { useEffect, useMemo, useState, useSyncExternalStore, useRef } from "react";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { confirmInApp } from "../../ui/appConfirm";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { SettingsSection } from "../settingsLayout";

export function ProjectStorageBrowser({ project }: { project: ProjectOverview["project"] }) {
  const command = useAtomCommand(serverEnvironment.projectStorage, { reportFailure: false });
  const browser = useMemo(
    () =>
      createStorageBrowser(async (request) => {
        const result = await command({
          environmentId: project.environmentId,
          input: { projectId: project.id, request },
        });
        if (result._tag !== "Success") throw squashAtomCommandFailure(result);
        return result.value;
      }),
    [command, project.environmentId, project.id],
  );
  const state = useSyncExternalStore(browser.subscribe, browser.snapshot);
  useEffect(() => browser.close, [browser]);
  const [visible, setVisible] = useState(false);
  const [cleanup, setCleanup] = useState(false);
  const { listing, file, review, receipt, busy, folder, offset, notice, selected } = state;
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!visible) return;
    panel.current?.focus({ preventScroll: true });
    panel.current?.scrollIntoView({ block: "start" });
  }, [visible, folder, file, review, receipt, offset, listing?.candidateOffset, cleanup, notice]);
  const { candidates, valid, emptyMessage, reviewLabel, range, previous, next } = storageOptions(
    state,
    Date.now(),
  );
  const open = async () => {
    if (!(await confirmInApp(storageWarning, { confirmLabel: "Show files" }))) return;
    setVisible(true);
    void browser.browse("");
  };
  const up = folder.split("/").slice(0, -1).join("/");
  return (
    <SettingsSection
      title="Project files"
      icon={<HardDriveIcon />}
      headerAction={
        !visible ? (
          <Button size="sm" variant="outline" onClick={() => void open()}>
            Browse files
          </Button>
        ) : (
          <div className="flex flex-wrap gap-2">
            {busy === "scan" ? (
              <Button size="sm" variant="outline" onClick={browser.cancel}>
                Cancel scan
              </Button>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={!!busy}
                onClick={() => void browser.browse(folder)}
              >
                Refresh
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              disabled={busy === "delete"}
              onClick={() => {
                browser.close();
                setVisible(false);
                setCleanup(false);
              }}
            >
              Close
            </Button>
          </div>
        )
      }
    >
      {!visible ? (
        <p className="px-1 text-sm text-muted-foreground">
          Explore folders by size, preview files and review cache cleanup.
        </p>
      ) : (
        <div
          ref={panel}
          tabIndex={-1}
          aria-label="Folder contents"
          role="region"
          className="scroll-mt-16 min-w-0 space-y-3 rounded-2xl border border-border bg-card p-3 text-sm [overflow-wrap:anywhere] sm:p-4"
        >
          <div className="flex flex-wrap items-center gap-2">
            {folder && (
              <Button
                size="sm"
                variant="outline"
                disabled={!!busy}
                onClick={() => {
                  setCleanup(false);
                  void browser.browse(up);
                }}
              >
                Up
              </Button>
            )}
            <span className="min-w-0 flex-1 font-mono text-xs">/{folder}</span>
            {listing?.done && !file && (
              <Button
                size="sm"
                variant="outline"
                disabled={!!busy}
                onClick={() => {
                  browser.dismiss();
                  setCleanup(!cleanup);
                }}
              >
                {cleanup ? "Show files" : reviewLabel}
              </Button>
            )}
          </div>
          <div role="status" className="space-y-1 text-xs text-muted-foreground">
            {busy && (
              <p>
                {busy === "scan"
                  ? "Scanning…"
                  : busy === "delete"
                    ? "Rechecking and removing…"
                    : "Loading…"}
              </p>
            )}
            {listing && <p>{storageSummary(listing)}</p>}
            {notice && <p className="whitespace-pre-wrap text-destructive">{notice}</p>}
            {receipt && (
              <p className="whitespace-pre-wrap text-foreground">{storageReceipt(receipt)}</p>
            )}
          </div>
          {file ? (
            <div className="space-y-2">
              <Button size="sm" variant="outline" onClick={browser.dismiss}>
                Back to files
              </Button>
              <p className="font-medium">{file.entry.path}</p>
              <p className="text-xs text-muted-foreground">
                {storageDetail(file.entry)} · Modified{" "}
                {new Date(file.entry.modified).toLocaleString()}
              </p>
              <pre className="max-h-72 overflow-auto rounded-lg bg-muted p-3 text-xs whitespace-pre-wrap">
                {file.preview || "Empty file"}
              </pre>
            </div>
          ) : cleanup && listing?.done ? (
            review ? (
              <div className="space-y-3" role="alert">
                <p className="font-medium">
                  Dry run · {formatByteSize(review.estimated)} estimated savings
                </p>
                <p>
                  These exact files will be permanently deleted. Confirmation expires in one minute.
                </p>
                {review.targets.map((item) => (
                  <p key={item.path} className="font-mono text-xs">
                    {item.path} · {formatByteSize(item.bytes)}
                  </p>
                ))}
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" onClick={browser.dismiss}>
                    Cancel
                  </Button>
                  <Button size="sm" variant="destructive" onClick={() => void browser.confirm()}>
                    Delete {review.targets.length} permanently
                  </Button>
                </div>
              </div>
            ) : candidates.length === 0 ? (
              <p>{emptyMessage}</p>
            ) : (
              <div className="space-y-3">
                <p className="text-xs text-muted-foreground">
                  {storageLimits} Changing a filter clears the selection.
                </p>
                <div className="flex flex-wrap gap-3">
                  {(["days", "keep", "exclude"] as const).map((key) => (
                    <label key={key} className="min-w-28 flex-1 space-y-1 text-xs">
                      {key === "days"
                        ? "Minimum days"
                        : key === "keep"
                          ? "Keep newest"
                          : "Exclude path containing"}
                      <Input
                        disabled={!!busy}
                        value={state[key]}
                        inputMode={key === "exclude" ? "text" : "numeric"}
                        onChange={(event) => browser.limits({ [key]: event.target.value })}
                      />
                    </label>
                  ))}
                </div>
                {range && (
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    {previous !== null && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!!busy}
                        onClick={() => void browser.candidatePage(previous)}
                      >
                        Previous caches
                      </Button>
                    )}
                    <span role="status">{range}</span>
                    {next !== null && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!!busy}
                        onClick={() => void browser.candidatePage(next)}
                      >
                        Next caches
                      </Button>
                    )}
                  </div>
                )}
                <Button
                  size="sm"
                  disabled={!valid || !selected.length || !!busy}
                  onClick={() => void browser.review()}
                >
                  Dry run ({selected.length})
                </Button>
                {candidates.map(({ entry, label, protectedBy }) => (
                  <label key={entry.path} className="flex items-start gap-2">
                    <input
                      className="mt-1"
                      type="checkbox"
                      disabled={
                        !!busy ||
                        !!protectedBy ||
                        (selected.length >= 20 && !selected.includes(entry.path))
                      }
                      checked={selected.includes(entry.path)}
                      onChange={() => browser.toggle(entry.path)}
                    />
                    <span>
                      {entry.path}
                      <span className="block text-xs text-muted-foreground">{label}</span>
                    </span>
                  </label>
                ))}
              </div>
            )
          ) : (
            listing && (
              <div className="divide-y divide-border/60">
                {!listing.entries.length && listing.done && <p>Empty folder</p>}
                {listing.entries.map((item) => {
                  const Icon = item.kind === "folder" ? FolderIcon : FileIcon;
                  return (
                    <button
                      key={item.path}
                      className="flex w-full items-center gap-2 rounded-md px-1 py-2 text-left hover:bg-muted focus-visible:ring-2 disabled:opacity-60"
                      disabled={!!busy || item.kind === "skipped"}
                      onClick={() => {
                        setCleanup(false);
                        void (item.kind === "folder"
                          ? browser.browse(item.path)
                          : browser.inspect(item.path));
                      }}
                    >
                      <Icon className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 whitespace-pre-wrap">
                        {item.path.split("/").pop()}
                      </span>
                      <span className="max-w-[45%] text-right text-xs text-muted-foreground tabular-nums">
                        {storageDetail(item)}
                      </span>
                      <ChevronRightIcon className="size-3 shrink-0" />
                    </button>
                  );
                })}
                {listing.done && listing.folders > storagePageSize && (
                  <div className="flex gap-2 pt-2">
                    {offset > 0 && (
                      <Button
                        size="sm"
                        disabled={!!busy}
                        variant="outline"
                        onClick={() => void browser.page(offset - storagePageSize)}
                      >
                        Previous
                      </Button>
                    )}
                    {offset + storagePageSize < listing.folders && (
                      <Button
                        size="sm"
                        disabled={!!busy}
                        variant="outline"
                        onClick={() => void browser.page(offset + storagePageSize)}
                      >
                        Next
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )
          )}
        </div>
      )}
    </SettingsSection>
  );
}
