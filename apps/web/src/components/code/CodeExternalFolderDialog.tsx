import {
  canNavigateUp,
  ensureBrowseDirectoryPath,
  getBrowseDirectoryPath,
  getBrowseParentPath,
  inferProjectTitleFromPath,
} from "@t3tools/client-runtime/state/projects";
import type { EnvironmentId } from "@t3tools/contracts";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import { RedactedInlineText } from "~/components/settings/RedactedSensitiveText";
import { isExplicitRelativePath } from "@t3tools/shared/path";
import { ArrowUp, Check, Folder, FolderOpen, History, LoaderCircle, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { readLocalApi } from "~/localApi";
import { useEnvironment, usePrimaryEnvironmentId } from "~/state/environments";
import { filesystemEnvironment } from "~/state/filesystem";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { parseWslUncPath, resolveProjectPickerTarget } from "~/wslPaths";

import { isSameWorkspaceRoot, normalizeExternalFolderPath } from "./codeIdeStore";
import { useLatestRef } from "~/hooks/useLatestRef";

export interface CodeExternalFolderDialogProps {
  readonly open: boolean;
  readonly purpose?: "git-repository" | "deploy-workspace";
  readonly environmentId: EnvironmentId;
  readonly projectCwd: string;
  readonly projectName: string;
  readonly activeCwd: string;
  readonly isExternalRoot: boolean;
  readonly recentFolders: ReadonlyArray<string>;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSelectFolder: (folderPath: string | null) => void | Promise<string | null>;
}

function needsHostResolution(candidate: string): boolean {
  return (
    candidate === "~" ||
    candidate.startsWith("~/") ||
    candidate.startsWith("~\\") ||
    isExplicitRelativePath(candidate)
  );
}

export function CodeExternalFolderDialog({
  open,
  purpose,
  environmentId,
  projectCwd,
  projectName,
  activeCwd,
  isExternalRoot,
  recentFolders,
  onOpenChange,
  onSelectFolder,
}: CodeExternalFolderDialogProps) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environment = useEnvironment(environmentId);
  const localApi = readLocalApi();
  const isDesktopLocal =
    environment !== null && isDesktopLocalConnectionTarget(environment.entry.target);
  const desktopInstanceId = useMemo(() => {
    if (!isDesktopLocal || !environment?.displayUrl) return null;
    try {
      const bootstraps = window.desktopBridge?.getLocalEnvironmentBootstraps?.() ?? [];
      return (
        bootstraps.find((bootstrap) => bootstrap.httpBaseUrl === environment.displayUrl)?.id ?? null
      );
    } catch {
      return null;
    }
  }, [environment?.displayUrl, isDesktopLocal]);
  const isLinuxEnvironment =
    environment?.serverConfig?.environment.platform.os.toLowerCase() === "linux";
  const canUseNativePicker =
    localApi !== null &&
    (environmentId === primaryEnvironmentId || (isDesktopLocal && desktopInstanceId !== null));

  const errorId = useId();
  const [pathInput, setPathInput] = useState("");
  const [directory, setDirectory] = useState(activeCwd);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [pickingNative, setPickingNative] = useState(false);

  const openRef = useLatestRef(open);
  const requestSeqRef = useRef(0);

  const probePaths = useAtomCommand(filesystemEnvironment.pathsExistNow, {
    reportFailure: false,
  });
  const browseNow = useAtomCommand(filesystemEnvironment.browseNow, {
    reportFailure: false,
  });

  useEffect(() => {
    requestSeqRef.current += 1;
    if (open) {
      setPathInput("");
      setDirectory(activeCwd);
      setErrorMessage(null);
      setVerifying(false);
      setPickingNative(false);
    }
    return () => {
      requestSeqRef.current += 1;
    };
  }, [activeCwd, environmentId, open]);

  const browseQueryPath = useMemo(() => {
    const trimmed = pathInput.trim();
    if (!trimmed) return ensureBrowseDirectoryPath(directory);
    return ensureBrowseDirectoryPath(trimmed);
  }, [directory, pathInput]);

  const browseQuery = useEnvironmentQuery(
    open && browseQueryPath.length > 0
      ? filesystemEnvironment.browse({
          environmentId,
          input: {
            partialPath: browseQueryPath,
            cwd: projectCwd,
          },
        })
      : null,
  );

  const currentParentPath = browseQuery.data?.parentPath ?? getBrowseDirectoryPath(browseQueryPath);
  const upParentPath = getBrowseParentPath(ensureBrowseDirectoryPath(currentParentPath));
  const showUpButton =
    canNavigateUp(ensureBrowseDirectoryPath(currentParentPath)) &&
    upParentPath !== null &&
    !isSameWorkspaceRoot(upParentPath, currentParentPath);

  const busy = verifying || pickingNative;

  const confirmFolder = useCallback(
    async (rawCandidate: string) => {
      if (verifying || pickingNative) return;
      const normalized = normalizeExternalFolderPath(rawCandidate);
      if (!normalized) {
        setErrorMessage("Enter a valid folder path.");
        return;
      }
      const seq = ++requestSeqRef.current;
      const isCurrent = () => openRef.current && requestSeqRef.current === seq;

      setVerifying(true);
      setErrorMessage(null);
      const select = async (path: string | null) => {
        const error = await onSelectFolder(path);
        if (!isCurrent()) return;
        setVerifying(false);
        if (error) {
          setErrorMessage(error);
        } else {
          onOpenChange(false);
        }
      };

      let resolvedCandidate = normalized;
      if (needsHostResolution(normalized)) {
        const resolved = await browseNow({
          environmentId,
          input: {
            partialPath: ensureBrowseDirectoryPath(normalized),
            cwd: projectCwd,
          },
        });
        if (!isCurrent()) return;
        if (resolved._tag === "Success") {
          const hostParent = normalizeExternalFolderPath(resolved.value.parentPath);
          if (hostParent) {
            resolvedCandidate = hostParent;
          }
        }
      }

      if (isSameWorkspaceRoot(resolvedCandidate, projectCwd)) {
        await select(null);
        return;
      }

      const probe = await probePaths({
        environmentId,
        input: { paths: [resolvedCandidate] },
      });
      if (!isCurrent()) return;
      if (probe._tag === "Success") {
        const result = probe.value.entries[0];
        if (result?.kind === "directory") {
          await select(resolvedCandidate);
          return;
        }
        setVerifying(false);
        if (result?.kind === "file") {
          setErrorMessage("That path is a file. Select its parent folder instead.");
          return;
        }
        if (result?.kind === "missing") {
          setErrorMessage("Folder not found on this environment.");
          return;
        }
      }
      setVerifying(false);
      setErrorMessage("Could not verify that folder on this environment.");
    },
    [
      browseNow,
      environmentId,
      onOpenChange,
      onSelectFolder,
      pickingNative,
      probePaths,
      projectCwd,
      verifying,
    ],
  );

  const handleNativePick = useCallback(async () => {
    const api = readLocalApi();
    if (!api || verifying || pickingNative) return;
    const seq = ++requestSeqRef.current;
    const isCurrent = () => openRef.current && requestSeqRef.current === seq;

    setPickingNative(true);
    setErrorMessage(null);
    try {
      const desktopWslState =
        environmentId === primaryEnvironmentId && isLinuxEnvironment
          ? ((await window.desktopBridge?.getWslState().catch(() => null)) ?? null)
          : null;
      if (!isCurrent()) return;
      const pickerTargetEnvironmentId = resolveProjectPickerTarget({
        browseEnvironmentId: environmentId,
        primaryEnvironmentId,
        desktopInstanceId,
        wslConfiguration: desktopWslState,
      });
      const pickerOptions = {
        initialPath: activeCwd,
        ...(pickerTargetEnvironmentId ? { targetEnvironmentId: pickerTargetEnvironmentId } : {}),
      };
      const picked = await api.dialogs.pickFolder(pickerOptions);
      if (!isCurrent()) return;
      if (picked) {
        const wslParsed = isLinuxEnvironment ? parseWslUncPath(picked) : null;
        const normalizedPicked = normalizeExternalFolderPath(wslParsed?.linuxPath ?? picked);
        if (normalizedPicked) {
          setPathInput("");
          setDirectory(normalizedPicked);
          const error = await onSelectFolder(
            isSameWorkspaceRoot(normalizedPicked, projectCwd) ? null : normalizedPicked,
          );
          if (!isCurrent()) return;
          if (error) setErrorMessage(error);
          else onOpenChange(false);
        }
      }
    } catch {
      // Ignore canceled picker.
    } finally {
      if (isCurrent()) {
        setPickingNative(false);
      }
    }
  }, [
    activeCwd,
    desktopInstanceId,
    environmentId,
    isLinuxEnvironment,
    onOpenChange,
    onSelectFolder,
    pickingNative,
    primaryEnvironmentId,
    projectCwd,
    verifying,
  ]);

  const filteredRecents = useMemo(
    () => recentFolders.filter((folder) => !isSameWorkspaceRoot(folder, projectCwd)),
    [projectCwd, recentFolders],
  );

  const entries = browseQuery.data?.entries ?? [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] max-w-lg flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FolderOpen className="size-4 text-gold-600 dark:text-gold-400" />
            {purpose === "git-repository"
              ? "Browse for a Git repository"
              : purpose === "deploy-workspace"
                ? "Browse for a deployment directory"
                : "Code Folder for This Thread"}
          </DialogTitle>
          <DialogDescription>
            {purpose === "git-repository"
              ? "Choose a folder on this environment. Vibe checks Git and resolves the repository root."
              : purpose === "deploy-workspace"
                ? "Choose the host folder where the Deploy Agent will run."
                : "Browse or enter any folder on this environment. Saved independently for this chat thread without changing the project workspace."}
          </DialogDescription>
        </DialogHeader>

        <form
          className="flex min-h-0 flex-1 flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void confirmFolder(pathInput.trim() || currentParentPath);
          }}
        >
          <div className="flex items-center gap-1.5">
            <Input
              value={pathInput}
              type={redactSensitiveTextInline(pathInput) === pathInput ? "text" : "password"}
              aria-describedby={errorMessage ? errorId : undefined}
              aria-invalid={errorMessage ? true : undefined}
              disabled={busy}
              aria-label="Workspace folder path"
              onChange={(event) => {
                setPathInput(event.target.value);
                setErrorMessage(null);
              }}
              placeholder="/path/to/folder or D:/path/to/folder"
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className="min-w-0 flex-1 font-mono text-base sm:text-xs"
            />
            {canUseNativePicker ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void handleNativePick()}
              >
                {pickingNative ? <LoaderCircle className="size-3.5 animate-spin" /> : "Browse…"}
              </Button>
            ) : null}
          </div>

          {errorMessage ? (
            <div
              id={errorId}
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
            >
              <RedactedInlineText text={errorMessage} />
            </div>
          ) : null}

          {isExternalRoot ? (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs">
              <div className="min-w-0 flex-1">
                <div className="font-medium text-amber-800 dark:text-amber-300">
                  Using external folder
                </div>
                <div className="truncate font-mono text-[11px] text-muted-foreground">
                  <RedactedInlineText text={activeCwd} />
                </div>
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  onSelectFolder(null);
                  onOpenChange(false);
                }}
              >
                <RotateCcw className="mr-1 size-3" />
                Reset to {projectName}
              </Button>
            </div>
          ) : null}

          {filteredRecents.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                <History className="size-3" />
                <span>Recent external folders</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {filteredRecents.map((folder) => {
                  const selected = isSameWorkspaceRoot(folder, activeCwd);
                  return (
                    <button
                      key={folder}
                      type="button"
                      disabled={busy}
                      title={redactSensitiveTextInline(folder)}
                      onClick={() => void confirmFolder(folder)}
                      className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-card px-2 py-1 text-left text-xs hover:bg-accent disabled:opacity-50"
                    >
                      <Folder className="size-3 shrink-0 text-gold-600 dark:text-gold-400" />
                      <span className="truncate font-medium">
                        {redactSensitiveTextInline(inferProjectTitleFromPath(folder))}
                      </span>
                      {selected ? (
                        <Check className="size-3 shrink-0 text-emerald-700 dark:text-emerald-400" />
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          {/* Remote & local directory browser */}
          <div className="flex min-h-48 max-h-64 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card/30">
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-card/60 px-2.5 py-1.5 text-[11px]">
              <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">
                <RedactedInlineText text={currentParentPath} />
              </span>
              {showUpButton && upParentPath ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="max-sm:min-h-11 max-sm:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                  disabled={busy}
                  onClick={() => {
                    setPathInput("");
                    setDirectory(upParentPath);
                    setErrorMessage(null);
                  }}
                >
                  <ArrowUp className="mr-1 size-3" />
                  Up
                </Button>
              ) : null}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto py-1">
              {browseQuery.isPending && entries.length === 0 ? (
                <div className="flex items-center justify-center py-8 text-muted-foreground">
                  <LoaderCircle className="size-4 animate-spin" />
                </div>
              ) : entries.length === 0 ? (
                <div className="px-3 py-6 text-center text-xs text-muted-foreground">
                  {browseQuery.error
                    ? "Enter an existing folder path above to browse its subfolders."
                    : "No subfolders in this directory."}
                </div>
              ) : (
                entries.map((entry) => (
                  <div
                    key={entry.fullPath}
                    className="group flex min-h-9 w-full items-center gap-1 pr-2 hover:bg-accent/60"
                  >
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setPathInput("");
                        setDirectory(entry.fullPath);
                        setErrorMessage(null);
                      }}
                      className="flex min-h-11 sm:min-h-9 pointer-coarse:min-h-11 min-w-0 flex-1 items-center gap-2 px-3 py-1.5 text-left text-xs disabled:opacity-50"
                    >
                      <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                        {redactSensitiveTextInline(entry.name)}
                      </span>
                    </button>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => void confirmFolder(entry.fullPath)}
                      aria-label={`Select ${redactSensitiveTextInline(entry.name)}`}
                      className="min-h-11 sm:min-h-6 pointer-coarse:min-h-11 shrink-0 px-2 text-[11px] opacity-80 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100"
                    >
                      Select
                    </Button>
                  </div>
                ))
              )}
            </div>
          </div>

          <DialogFooter className="gap-2">
            <DialogClose
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="max-sm:min-h-11 pointer-coarse:min-h-11"
                />
              }
            >
              Cancel
            </DialogClose>
            <Button
              type="submit"
              size="sm"
              className="max-sm:min-h-11 pointer-coarse:min-h-11"
              disabled={busy || !(pathInput.trim() || currentParentPath)}
            >
              {verifying ? (
                <>
                  <LoaderCircle className="mr-1.5 size-3.5 animate-spin" />
                  Checking…
                </>
              ) : (
                "Use This Folder"
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
