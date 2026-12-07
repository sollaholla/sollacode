import type {
  ContextMenuItem as TreeContextMenuItem,
  ContextMenuOpenContext as TreeContextMenuOpenContext,
} from "@pierre/trees";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectEntry, ScopedThreadRef } from "@t3tools/contracts";
import { FileTree, useFileTree, useFileTreeSearch } from "@pierre/trees/react";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { FilePlus, FolderPlus, RotateCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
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
import { InputGroup, InputGroupInput } from "~/components/ui/input-group";
import { toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useComposerHandleContext } from "~/composerHandleContext";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { useTheme } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { T3_PIERRE_ICONS } from "~/pierre-icons";
import { useRightPanelStore } from "~/rightPanelStore";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { resolvePathLinkTarget } from "~/terminal-links";

import {
  creationParentPrefix,
  normalizeWorkspaceEntryInput,
  resolveDeletedFileSurfaces,
  resolveRenamedFileTabTargets,
  validateWorkspaceEntryPath,
} from "./fileCrudUtils";
import { createFileTreeDragMentionController } from "./fileTreeDragMention";
import { invalidateProjectFileQueryData, useProjectEntriesQuery } from "./projectFilesQueryState";
import { useLatestRef } from "~/hooks/useLatestRef";

interface FileBrowserPanelProps {
  environmentId: EnvironmentId;
  cwd: string;
  projectName: string;
  threadRef: ScopedThreadRef;
  /** True when browsing a folder outside the project root; emits full paths in mentions and skips project file-tab retargeting. */
  isExternalRoot?: boolean;
  /** File currently open in the preview pane; revealed and selected in the tree. */
  selectedPath: string | null;
  /** Bumped when the same path should be revealed again (e.g. re-opened from search). */
  selectedPathRevealId: number;
  onOpenFile: (relativePath: string) => void;
  /**
   * Flush pending edits before renaming an open file so edits are not lost.
   * Returns `false` if pending edits failed to save or have an unresolved conflict.
   */
  onBeforeRenamePath?: (relativePath: string) => Promise<boolean>;
  /** Clear stale mtime/status metadata after creating a file at a path. */
  onAfterCreatePath?: (relativePath: string) => void;
  /** Clear stale mtime/status metadata after renaming a path. */
  onAfterRenamePaths?: (fromRelativePath: string, toRelativePath: string) => void;
  /** Clear pending/cached editor state after a path is confirmed deleted. */
  onAfterDeletePath?: (relativePath: string) => void;
}

type EntryDialogState =
  | { readonly mode: "new-file"; readonly initialValue: string }
  | { readonly mode: "new-folder"; readonly initialValue: string }
  | {
      readonly mode: "rename";
      readonly fromRelativePath: string;
      readonly kind: ProjectEntry["kind"];
      readonly initialValue: string;
    };

interface DeleteConfirmState {
  readonly relativePath: string;
  readonly kind: ProjectEntry["kind"];
}

const TREE_UNSAFE_CSS = `
  :host {
    --trees-bg-override: transparent;
    --trees-selected-bg-override: color-mix(in srgb, currentColor 12%, transparent);
    --trees-hover-bg-override: color-mix(in srgb, currentColor 7%, transparent);
    --trees-border-color-override: color-mix(in srgb, currentColor 14%, transparent);
    --trees-font-family-override: var(--font-sans);
    --trees-font-size-override: 12px;
  }
  button[data-type='item'] { border-radius: 5px; }
`;

function treePath(entry: ProjectEntry): string {
  return entry.kind === "directory" ? `${entry.path}/` : entry.path;
}

function RefreshFilesButton(props: { isPending: boolean; onRefresh: () => void }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="max-md:size-11 pointer-coarse:size-11"
            aria-label="Refresh workspace files"
            onClick={props.onRefresh}
          />
        }
      >
        <RotateCw className={cn(props.isPending && "animate-spin")} />
      </TooltipTrigger>
      <TooltipPopup>{props.isPending ? "Refreshing…" : "Refresh files"}</TooltipPopup>
    </Tooltip>
  );
}

function FileSearchField(props: {
  ariaLabel: string;
  name: string;
  onClose: () => void;
  onValueChange: (value: string) => void;
  value: string;
}) {
  return (
    <InputGroup
      variant="ghost"
      className="h-11 min-w-0 flex-1 rounded-md sm:h-7 pointer-coarse:h-11"
    >
      <InputGroupInput
        type="search"
        name={props.name}
        size="sm"
        value={props.value}
        aria-label={props.ariaLabel}
        placeholder="Search files"
        spellCheck={false}
        onChange={(event) => props.onValueChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          props.onClose();
          event.currentTarget.blur();
        }}
      />
    </InputGroup>
  );
}

function commandErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return fallback;
}

export default function FileBrowserPanel({
  environmentId,
  cwd,
  projectName,
  threadRef,
  isExternalRoot = false,
  selectedPath,
  selectedPathRevealId,
  onOpenFile,
  onBeforeRenamePath,
  onAfterCreatePath,
  onAfterRenamePaths,
  onAfterDeletePath,
}: FileBrowserPanelProps) {
  const { resolvedTheme } = useTheme();
  const composerRef = useComposerHandleContext();
  const entriesQuery = useProjectEntriesQuery(environmentId, cwd);
  const writeFileCommand = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const createDirectoryCommand = useAtomCommand(projectEnvironment.createDirectory, {
    reportFailure: false,
  });
  const renameEntryCommand = useAtomCommand(projectEnvironment.renameEntry, {
    reportFailure: false,
  });
  const deleteEntryCommand = useAtomCommand(projectEnvironment.deleteEntry, {
    reportFailure: false,
  });
  const entries = entriesQuery.data?.entries ?? [];
  const entryKinds = useMemo(
    () => new Map(entries.map((entry) => [entry.path, entry.kind] as const)),
    [entries],
  );
  const entryKindsRef = useRef<ReadonlyMap<string, ProjectEntry["kind"]>>(entryKinds);
  const treePaths = useMemo(() => entries.map(treePath), [entries]);
  const previousTreePathsRef = useRef<readonly string[]>([]);
  const syncingSelectionRef = useRef(false);
  const treeSelectionPathRef = useRef<string | null>(null);
  const lastInteractedPathRef = useRef<string | null>(null);
  const handledRevealRef = useRef<{ path: string; revealId: number } | null>(null);

  const [entryDialog, setEntryDialog] = useState<EntryDialogState | null>(null);
  const [entryInputValue, setEntryInputValue] = useState("");
  const [entryError, setEntryError] = useState<string | null>(null);
  const [entrySubmitting, setEntrySubmitting] = useState(false);
  const entryInputRef = useRef<HTMLInputElement>(null);

  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirmState | null>(null);
  const [deleteSubmitting, setDeleteSubmitting] = useState(false);

  const openEntryDialog = useCallback((dialog: EntryDialogState) => {
    setEntryDialog(dialog);
    setEntryInputValue(dialog.initialValue);
    setEntryError(null);
    setEntrySubmitting(false);
  }, []);

  useEffect(() => {
    if (!entryDialog) return;
    const frameId = requestAnimationFrame(() => {
      const input = entryInputRef.current;
      if (!input) return;
      input.focus();
      if (entryDialog.mode === "rename") {
        const value = input.value;
        const slashIndex = value.lastIndexOf("/");
        const nameStart = slashIndex >= 0 ? slashIndex + 1 : 0;
        const dotIndex = entryDialog.kind === "file" ? value.lastIndexOf(".") : -1;
        const nameEnd = dotIndex > nameStart ? dotIndex : value.length;
        input.setSelectionRange(nameStart, nameEnd);
      } else {
        input.setSelectionRange(input.value.length, input.value.length);
      }
    });
    return () => cancelAnimationFrame(frameId);
  }, [entryDialog]);

  const defaultCreationPrefix = useCallback(() => {
    const candidate = lastInteractedPathRef.current ?? selectedPath;
    if (!candidate) return "";
    return creationParentPrefix(candidate, entryKindsRef.current.get(candidate));
  }, [selectedPath]);

  const handleOpenNewFile = useCallback(
    (targetPath?: string, targetKind?: ProjectEntry["kind"]) => {
      const prefix =
        targetPath !== undefined
          ? creationParentPrefix(targetPath, targetKind)
          : defaultCreationPrefix();
      openEntryDialog({ mode: "new-file", initialValue: prefix });
    },
    [defaultCreationPrefix, openEntryDialog],
  );

  const handleOpenNewFolder = useCallback(
    (targetPath?: string, targetKind?: ProjectEntry["kind"]) => {
      const prefix =
        targetPath !== undefined
          ? creationParentPrefix(targetPath, targetKind)
          : defaultCreationPrefix();
      openEntryDialog({ mode: "new-folder", initialValue: prefix });
    },
    [defaultCreationPrefix, openEntryDialog],
  );

  const handleSubmitEntryDialog = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      if (!entryDialog || entrySubmitting) return;
      const validationError = validateWorkspaceEntryPath(entryInputValue);
      if (validationError) {
        setEntryError(validationError);
        return;
      }
      const normalizedPath = normalizeWorkspaceEntryInput(entryInputValue);
      setEntrySubmitting(true);
      setEntryError(null);

      if (entryDialog.mode === "new-file") {
        const result = await writeFileCommand({
          environmentId,
          input: {
            cwd,
            relativePath: normalizedPath,
            contents: "",
            createOnly: true,
          },
        });
        setEntrySubmitting(false);
        if (result._tag === "Success") {
          invalidateProjectFileQueryData(environmentId, cwd, result.value.relativePath);
          onAfterCreatePath?.(result.value.relativePath);
          lastInteractedPathRef.current = result.value.relativePath;
          setEntryDialog(null);
          entriesQuery.refresh();
          onOpenFile(result.value.relativePath);
          return;
        }
        if (isAtomCommandInterrupted(result)) return;
        setEntryError(
          commandErrorMessage(squashAtomCommandFailure(result), "Failed to create file."),
        );
        return;
      }

      if (entryDialog.mode === "new-folder") {
        const result = await createDirectoryCommand({
          environmentId,
          input: { cwd, relativePath: normalizedPath },
        });
        setEntrySubmitting(false);
        if (result._tag === "Success") {
          lastInteractedPathRef.current = result.value.relativePath;
          setEntryDialog(null);
          entriesQuery.refresh();
          return;
        }
        if (isAtomCommandInterrupted(result)) return;
        setEntryError(
          commandErrorMessage(squashAtomCommandFailure(result), "Failed to create folder."),
        );
        return;
      }

      // Rename flow
      if (normalizedPath === entryDialog.fromRelativePath) {
        setEntrySubmitting(false);
        setEntryDialog(null);
        return;
      }

      if (onBeforeRenamePath) {
        const readyToRename = await onBeforeRenamePath(entryDialog.fromRelativePath);
        if (!readyToRename) {
          setEntrySubmitting(false);
          setEntryError("Save or resolve pending edits before renaming.");
          return;
        }
      }

      const result = await renameEntryCommand({
        environmentId,
        input: {
          cwd,
          fromRelativePath: entryDialog.fromRelativePath,
          toRelativePath: normalizedPath,
        },
      });
      setEntrySubmitting(false);
      if (result._tag === "Success") {
        const { fromRelativePath, toRelativePath } = result.value;
        invalidateProjectFileQueryData(environmentId, cwd, fromRelativePath);
        invalidateProjectFileQueryData(environmentId, cwd, toRelativePath);
        onAfterRenamePaths?.(fromRelativePath, toRelativePath);
        if (!isExternalRoot) {
          const store = useRightPanelStore.getState();
          const surfaces = store.byThreadKey[scopedThreadKey(threadRef)]?.surfaces ?? [];
          const updates = resolveRenamedFileTabTargets(surfaces, fromRelativePath, toRelativePath);
          for (const update of updates) {
            invalidateProjectFileQueryData(environmentId, cwd, update.from);
            invalidateProjectFileQueryData(environmentId, cwd, update.to);
            store.retargetFile(threadRef, update.from, update.to);
          }
        }
        const interacted = lastInteractedPathRef.current;
        if (interacted === fromRelativePath) {
          lastInteractedPathRef.current = toRelativePath;
        } else if (interacted?.startsWith(`${fromRelativePath}/`)) {
          lastInteractedPathRef.current = `${toRelativePath}/${interacted.slice(fromRelativePath.length + 1)}`;
        }
        setEntryDialog(null);
        entriesQuery.refresh();
        return;
      }
      if (isAtomCommandInterrupted(result)) return;
      setEntryError(commandErrorMessage(squashAtomCommandFailure(result), "Failed to rename."));
    },
    [
      createDirectoryCommand,
      cwd,
      entriesQuery,
      entryDialog,
      entryInputValue,
      entrySubmitting,
      environmentId,
      isExternalRoot,
      onAfterCreatePath,
      onAfterRenamePaths,
      onBeforeRenamePath,
      onOpenFile,
      renameEntryCommand,
      threadRef,
      writeFileCommand,
    ],
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteConfirm || deleteSubmitting) return;
    setDeleteSubmitting(true);
    const { relativePath: targetPath, kind } = deleteConfirm;

    const result = await deleteEntryCommand({
      environmentId,
      input: {
        cwd,
        relativePath: targetPath,
        recursive: kind === "directory",
      },
    });
    setDeleteSubmitting(false);
    if (result._tag === "Success") {
      const deletedPath = result.value.relativePath;
      onAfterDeletePath?.(deletedPath);
      invalidateProjectFileQueryData(environmentId, cwd, deletedPath);
      if (!isExternalRoot) {
        const store = useRightPanelStore.getState();
        const surfaces = store.byThreadKey[scopedThreadKey(threadRef)]?.surfaces ?? [];
        const affected = resolveDeletedFileSurfaces(surfaces, deletedPath);
        for (const surface of affected) {
          invalidateProjectFileQueryData(environmentId, cwd, surface.relativePath);
          store.closeSurface(threadRef, surface.surfaceId);
        }
      }
      const interacted = lastInteractedPathRef.current;
      if (interacted === deletedPath || interacted?.startsWith(`${deletedPath}/`)) {
        lastInteractedPathRef.current = null;
      }
      setDeleteConfirm(null);
      entriesQuery.refresh();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const message = commandErrorMessage(
      squashAtomCommandFailure(result),
      "Failed to delete entry.",
    );
    toastManager.add({
      type: "error",
      title: kind === "directory" ? "Failed to delete folder" : "Failed to delete file",
      description: message,
    });
    setDeleteConfirm(null);
  }, [
    cwd,
    deleteConfirm,
    deleteEntryCommand,
    deleteSubmitting,
    entriesQuery,
    environmentId,
    isExternalRoot,
    onAfterDeletePath,
    threadRef,
  ]);

  // The tree renders rows in shadow DOM and its anchor rect is unreliable, so
  // capture the right-click position ourselves; contextmenu is a composed
  // event, so a capture-phase listener sees it with viewport coordinates.
  const contextMenuPointerRef = useRef<{ x: number; y: number; at: number } | null>(null);
  useEffect(() => {
    const capturePointer = (event: MouseEvent) => {
      contextMenuPointerRef.current = { x: event.clientX, y: event.clientY, at: event.timeStamp };
    };
    document.addEventListener("contextmenu", capturePointer, true);
    return () => document.removeEventListener("contextmenu", capturePointer, true);
  }, []);

  const showEntryContextMenu = async (
    item: TreeContextMenuItem,
    context: TreeContextMenuOpenContext,
  ) => {
    const api = readLocalApi();
    if (!api) {
      context.close();
      return;
    }
    const relativePath = item.path.replace(/\/$/, "");
    const kind: ProjectEntry["kind"] =
      entryKindsRef.current.get(relativePath) ?? (item.path.endsWith("/") ? "directory" : "file");
    const referencePath = isExternalRoot ? resolvePathLinkTarget(relativePath, cwd) : relativePath;
    const mention = serializeComposerFileLink(referencePath);
    const pointer = contextMenuPointerRef.current;
    const pointerIsFresh = pointer !== null && performance.now() - pointer.at < 1000;
    const anchorRect = context.anchorElement.getBoundingClientRect();
    const position = pointerIsFresh
      ? { x: pointer.x, y: pointer.y }
      : { x: anchorRect.left, y: anchorRect.bottom };
    try {
      const clicked = await api.contextMenu.show(
        [
          { id: "new-file", label: "New file…" },
          { id: "new-folder", label: "New folder…" },
          { id: "rename", label: "Rename…", separatorBefore: true },
          { id: "delete", label: "Delete…", destructive: true },
          {
            id: "copy-path",
            label: isExternalRoot ? "Copy path" : "Copy relative path",
            separatorBefore: true,
          },
          { id: "copy-mention", label: "Copy mention" },
          { id: "add-to-chat", label: "Add to chat" },
        ],
        position,
      );
      if (clicked === "new-file") {
        handleOpenNewFile(relativePath, kind);
        return;
      }
      if (clicked === "new-folder") {
        handleOpenNewFolder(relativePath, kind);
        return;
      }
      if (clicked === "rename") {
        openEntryDialog({
          mode: "rename",
          fromRelativePath: relativePath,
          kind,
          initialValue: relativePath,
        });
        return;
      }
      if (clicked === "delete") {
        setDeleteConfirm({ relativePath, kind });
        return;
      }
      if (clicked === "copy-path") {
        try {
          await writeTextToClipboard(referencePath);
          toastManager.add({
            type: "success",
            title: "Path copied",
            description: referencePath,
          });
        } catch (error) {
          toastManager.add({
            type: "error",
            title: "Failed to copy path",
            description: error instanceof Error ? error.message : "An error occurred.",
          });
        }
        return;
      }
      if (clicked === "copy-mention") {
        try {
          await writeTextToClipboard(mention);
          toastManager.add({
            type: "success",
            title: "Mention copied",
            description: referencePath,
          });
        } catch (error) {
          toastManager.add({
            type: "error",
            title: "Failed to copy mention",
            description: error instanceof Error ? error.message : "An error occurred.",
          });
        }
        return;
      }
      if (clicked === "add-to-chat") {
        const composer = composerRef?.current;
        if (!composer) {
          toastManager.add({
            type: "error",
            title: "Unable to add to chat",
            description: "Open a chat for this project and try again.",
          });
          return;
        }
        const inserted = composer.insertTextAtEnd(`${mention} `, { ensureLeadingBoundary: true });
        if (!inserted) {
          toastManager.add({
            type: "error",
            title: "Unable to add to chat",
            description: "The chat isn't ready to accept input right now.",
          });
        }
      }
    } finally {
      context.close();
    }
  };
  const showEntryContextMenuRef = useRef(showEntryContextMenu);
  useEffect(() => {
    showEntryContextMenuRef.current = showEntryContextMenu;
  });

  const treeModelRef = useRef<ReturnType<typeof useFileTree>["model"] | null>(null);
  const onOpenFileRef = useLatestRef(onOpenFile);
  const dragMention = useMemo(
    () =>
      createFileTreeDragMentionController({
        deselect: (path) => treeModelRef.current?.getItem(path)?.deselect(),
        ...(isExternalRoot
          ? {
              resolvePath: (path) => {
                const trimmed = path.replace(/\/+$/, "");
                return trimmed.length > 0 ? resolvePathLinkTarget(trimmed, cwd) : "";
              },
            }
          : {}),
      }),
    [cwd, isExternalRoot],
  );
  const dragMentionRef = useLatestRef(dragMention);
  const { model } = useFileTree({
    composition: {
      contextMenu: {
        triggerMode: "right-click",
        onOpen: (item, context) => {
          void showEntryContextMenuRef.current(item, context);
        },
      },
    },
    // Rows only need to be draggable so entries can be dropped into the chat
    // composer; rearranging files inside the tree stays off.
    dragAndDrop: { canDrop: () => false },
    density: "compact",
    fileTreeSearchMode: "hide-non-matches",
    flattenEmptyDirectories: true,
    initialExpansion: 1,
    icons: T3_PIERRE_ICONS,
    onSelectionChange: (selectedPaths) => {
      // The drag controller's selection cache must track every change,
      // including reveal-driven ones, or drags act on a stale selection.
      dragMentionRef.current.handleSelectionChange(selectedPaths);
      const latest = selectedPaths.at(-1)?.replace(/\/$/, "") ?? null;
      if (latest) {
        lastInteractedPathRef.current = latest;
      }
      // Selection changes driven by the reveal sync below are echoes of an
      // already-open file, not a request to open it again.
      if (syncingSelectionRef.current) return;
      // Starting a drag selects the dragged row; that selection is a side
      // effect of the gesture, not a request to open the file.
      if (dragMentionRef.current.isDragInProgress()) {
        return;
      }
      if (latest && entryKindsRef.current.get(latest) === "file") {
        treeSelectionPathRef.current = latest;
        onOpenFileRef.current(latest);
      }
    },
    paths: [],
    search: false,
    unsafeCSS: TREE_UNSAFE_CSS,
  });
  const search = useFileTreeSearch(model);
  const handleSearchValueChange = (value: string) => {
    if (value.trim().length === 0) {
      search.close();
      return;
    }
    search.setValue(value);
  };

  useEffect(() => {
    if (previousTreePathsRef.current === treePaths) return;
    entryKindsRef.current = entryKinds;
    previousTreePathsRef.current = treePaths;
    model.resetPaths(treePaths);
  }, [entryKinds, model, treePaths]);

  useEffect(() => {
    if (!selectedPath) {
      handledRevealRef.current = null;
      return;
    }
    const revealRequest = { path: selectedPath, revealId: selectedPathRevealId };
    const handledReveal = handledRevealRef.current;
    // Entry refreshes rebuild treePaths while the same preview stays open.
    // Replaying a handled reveal would close an active tree search and steal focus.
    if (
      handledReveal?.path === revealRequest.path &&
      handledReveal.revealId === revealRequest.revealId
    ) {
      return;
    }
    if (entryKinds.get(selectedPath) !== "file") return;
    const selectedItem = model.getItem(selectedPath);
    if (!selectedItem) return;

    // A selection that originated inside the tree (clicking a row, possibly
    // in an active tree search) is already visible; re-revealing it would
    // close the search and clobber the user's context. Only sync external
    // opens (file picker, content search, chat links).
    const selectedInTree = model
      .getSelectedPaths()
      .some((path) => path.replace(/\/$/, "") === selectedPath);
    if (selectedInTree && treeSelectionPathRef.current === selectedPath) {
      treeSelectionPathRef.current = null;
      handledRevealRef.current = revealRequest;
      return;
    }
    treeSelectionPathRef.current = null;
    handledRevealRef.current = revealRequest;

    syncingSelectionRef.current = true;
    model.closeSearch();
    for (const path of model.getSelectedPaths()) {
      model.getItem(path)?.deselect();
    }

    // Directory rows are registered with a trailing slash (see treePath), so
    // ancestor lookups must use the same form to expand them.
    const segments = selectedPath.split("/");
    let ancestorPath = "";
    for (const segment of segments.slice(0, -1)) {
      ancestorPath = ancestorPath ? `${ancestorPath}/${segment}` : segment;
      const item = model.getItem(`${ancestorPath}/`) ?? model.getItem(ancestorPath);
      if (item && "expand" in item) item.expand();
    }

    selectedItem.select();
    model.scrollToPath(selectedPath, { focus: true, offset: "center" });
    queueMicrotask(() => {
      syncingSelectionRef.current = false;
    });
  }, [entryKinds, model, selectedPath, selectedPathRevealId, treePaths]);

  // Tag tree drags with the composer mention payload. The row is read from
  // the composed event path (the tree's shadow root is open), so this does
  // not depend on running after the tree's own dragstart handler; the drag
  // data store is writable for every dragstart listener in the dispatch.
  // The capture phase runs before the tree's own dragstart handler selects
  // the dragged row, so the drag flag is up before that selection emits.
  const panelRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    treeModelRef.current = model;
  }, [model]);
  useEffect(() => {
    const panel = panelRef.current;
    if (panel === null) {
      return;
    }
    const handleDragStart = (event: DragEvent) => dragMention.handleDragStart(event);
    const handleDragEnd = () => dragMention.handleDragEnd();
    panel.addEventListener("dragstart", handleDragStart, true);
    panel.addEventListener("dragend", handleDragEnd);
    return () => {
      panel.removeEventListener("dragstart", handleDragStart, true);
      panel.removeEventListener("dragend", handleDragEnd);
    };
  }, [dragMention]);

  const entryDialogTitle =
    entryDialog?.mode === "new-file"
      ? "New file"
      : entryDialog?.mode === "new-folder"
        ? "New folder"
        : entryDialog?.kind === "directory"
          ? "Rename folder"
          : "Rename file";

  const entryDialogDescription =
    entryDialog?.mode === "new-file"
      ? "Enter a path relative to the workspace root. Missing parent folders will be created."
      : entryDialog?.mode === "new-folder"
        ? "Enter a folder path relative to the workspace root."
        : "Enter the new workspace-relative path.";

  const entryDialogSubmitLabel = entryDialog?.mode === "rename" ? "Rename" : "Create";

  return (
    <div
      ref={panelRef}
      className="flex min-h-0 flex-1 flex-col bg-background"
      data-file-browser-panel={`${environmentId}:${cwd}`}
    >
      <div
        className="surface-subheader gap-1 max-md:gap-1 pointer-coarse:gap-1 px-2"
        data-surface-subheader
      >
        <RefreshFilesButton isPending={entriesQuery.isPending} onRefresh={entriesQuery.refresh} />
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="max-md:size-11 pointer-coarse:size-11"
                aria-label="New file"
                onClick={() => handleOpenNewFile()}
              />
            }
          >
            <FilePlus />
          </TooltipTrigger>
          <TooltipPopup>New file</TooltipPopup>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="max-md:size-11 pointer-coarse:size-11"
                aria-label="New folder"
                onClick={() => handleOpenNewFolder()}
              />
            }
          >
            <FolderPlus />
          </TooltipTrigger>
          <TooltipPopup>New folder</TooltipPopup>
        </Tooltip>
        <FileSearchField
          name="project-files-search"
          ariaLabel={`Search ${projectName} files`}
          value={search.value}
          onValueChange={handleSearchValueChange}
          onClose={search.close}
        />
      </div>
      {entriesQuery.error && entriesQuery.data === null ? (
        <div className="p-4 text-xs leading-relaxed text-destructive">{entriesQuery.error}</div>
      ) : (
        <FileTree
          model={model}
          aria-label={`${projectName} files`}
          className="min-h-0 flex-1 overflow-hidden"
          style={{
            colorScheme: resolvedTheme,
            ["--trees-fg-override" as string]: "var(--foreground)",
          }}
        />
      )}

      <Dialog
        open={entryDialog !== null}
        onOpenChange={(open) => {
          if (!open && !entrySubmitting) {
            setEntryDialog(null);
            setEntryError(null);
          }
        }}
      >
        <DialogContent className="max-w-md">
          <form onSubmit={(event) => void handleSubmitEntryDialog(event)}>
            <DialogHeader>
              <DialogTitle>{entryDialogTitle}</DialogTitle>
              <DialogDescription>{entryDialogDescription}</DialogDescription>
            </DialogHeader>
            <div className="px-6 py-2">
              <Input
                ref={entryInputRef}
                value={entryInputValue}
                onChange={(event) => {
                  setEntryInputValue(event.target.value);
                  if (entryError) setEntryError(null);
                }}
                placeholder={
                  entryDialog?.mode === "new-folder" ? "src/components" : "src/example.ts"
                }
                aria-label={entryDialogTitle}
                spellCheck={false}
                disabled={entrySubmitting}
              />
              {entryError ? (
                <p className="mt-2 text-xs text-destructive" role="alert">
                  {entryError}
                </p>
              ) : null}
            </div>
            <DialogFooter>
              <DialogClose
                render={<Button type="button" variant="outline" disabled={entrySubmitting} />}
              >
                Cancel
              </DialogClose>
              <Button type="submit" disabled={entrySubmitting}>
                {entrySubmitting ? "Working…" : entryDialogSubmitLabel}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={deleteConfirm !== null}
        onOpenChange={(open) => {
          if (!open && !deleteSubmitting) {
            setDeleteConfirm(null);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {deleteConfirm?.kind === "directory" ? "Delete folder?" : "Delete file?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {deleteConfirm?.kind === "directory" ? (
                <>
                  Permanently delete{" "}
                  <span className="font-mono text-foreground">{deleteConfirm.relativePath}</span>{" "}
                  and all of its contents? This cannot be undone.
                </>
              ) : (
                <>
                  Permanently delete{" "}
                  <span className="font-mono text-foreground">{deleteConfirm?.relativePath}</span>?
                  This cannot be undone.
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              render={<Button type="button" variant="outline" disabled={deleteSubmitting} />}
            >
              Cancel
            </AlertDialogClose>
            <Button
              type="button"
              variant="destructive"
              disabled={deleteSubmitting}
              onClick={() => void handleConfirmDelete()}
            >
              {deleteSubmitting ? "Deleting…" : "Delete"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
