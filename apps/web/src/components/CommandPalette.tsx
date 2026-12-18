"use client";

import { createBrowseNavigationCoordinator } from "@t3tools/client-runtime/state/filesystem";
import type { ProjectId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { ArrowLeftIcon, FolderPlusIcon, SquarePenIcon } from "lucide-react";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";

import { useComposerHandleContext } from "../composerHandleContext";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useLatestRef } from "../hooks/useLatestRef";
import { useOnScreenKeyboard } from "../hooks/useOnScreenKeyboard";
import { useClientSettings } from "../hooks/useSettings";
import { resolveShortcutCommand, threadJumpIndexFromCommand } from "../keybindings";
import { isPreviewFocused } from "../lib/previewFocus";
import { cn, isMacPlatform } from "../lib/utils";
import { useListedProjects, useProjects, useThreadShells } from "../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { primaryServerKeybindingsAtom, primaryServerProvidersAtom } from "../state/server";
import { RenameAgentDialog, type AgentRenameTarget } from "./agents/RenameAgentDialog";
import { shouldRestoreComposerFocus } from "./ChatView.logic";
import {
  ADDON_ICON_CLASS,
  browseInputEndPaddingClass,
  type CommandPaletteActionItem,
  type CommandPaletteOpenIntent,
  type CommandPaletteSubmenuItem,
  type CommandPaletteView,
  enumerateCommandPaletteItems,
  filterCommandPaletteGroups,
  getCommandPaletteInputPlaceholder,
  getCommandPaletteMode,
  type SearchOverlayMode,
} from "./CommandPalette.logic";
import { CommandPaletteContent } from "./CommandPaletteContent";
import { CommandPaletteResults } from "./CommandPaletteResults";
import { remoteProjectInputPlaceholder } from "./commandPalette/addProjectRemote";
import {
  CommandPaletteInputAccessory,
  CommandPaletteRemoteProjectHeader,
} from "./commandPalette/CommandPaletteChrome";
import { useCommandPaletteAddProject } from "./commandPalette/useCommandPaletteAddProject";
import { useCommandPaletteItems } from "./commandPalette/useCommandPaletteItems";
import { ProjectFilePicker } from "./files/ProjectFilePicker";
import { ProjectContentSearchDialog } from "./search/ProjectContentSearchDialog";
import { Button } from "./ui/button";
import { CommandDialog, CommandDialogPopup } from "./ui/command";
import {
  focusElementIfAvailable,
  isActiveFocusInDocumentContent,
  restoreFocusWhenBackgroundInteractive,
  syncAriaHiddenInert,
} from "./ui/modalInert";
import { stackedThreadToast, toastManager } from "./ui/toast";

export function CommandPaletteOverlay(props: {
  readonly open: boolean;
  readonly mode: SearchOverlayMode;
  readonly openIntent: CommandPaletteOpenIntent | null;
  readonly restoreFocusRef?: React.RefObject<HTMLElement | null> | undefined;
  readonly setOpen: (open: boolean) => void;
  readonly toggleMode: (mode: SearchOverlayMode) => void;
  readonly clearOpenIntent: () => void;
}) {
  const [renameTarget, setRenameTarget] = useState<AgentRenameTarget | null>(null);
  const restoreFocusOnCompleteRef = useRef<(() => boolean) | null>(null);
  const openRef = useLatestRef(props.open);
  return (
    <>
      <CommandDialog
        open={props.open}
        onOpenChange={(open, eventDetails) => {
          if (!open && eventDetails.reason === "escape-key" && props.mode !== "command") {
            eventDetails.cancel();
            props.toggleMode("command");
            return;
          }
          props.setOpen(open);
        }}
        onOpenChangeComplete={(open) => {
          if (!open && !openRef.current) {
            restoreFocusOnCompleteRef.current?.();
          }
        }}
      >
        <CommandPaletteDialog
          onRenameAgent={setRenameTarget}
          open={props.open}
          mode={props.mode}
          openIntent={props.openIntent}
          restoreFocusRef={props.restoreFocusRef}
          restoreFocusOnCompleteRef={restoreFocusOnCompleteRef}
          setOpen={props.setOpen}
          openOverlayMode={props.toggleMode}
          clearOpenIntent={props.clearOpenIntent}
        />
      </CommandDialog>
      {renameTarget ? (
        <RenameAgentDialog {...renameTarget} onClose={() => setRenameTarget(null)} />
      ) : null}
    </>
  );
}

function CommandPaletteDialog(props: {
  readonly onRenameAgent: (target: AgentRenameTarget) => void;
  readonly open: boolean;
  readonly mode: SearchOverlayMode;
  readonly openIntent: CommandPaletteOpenIntent | null;
  readonly restoreFocusRef?: React.RefObject<HTMLElement | null> | undefined;
  readonly restoreFocusOnCompleteRef?: React.MutableRefObject<(() => boolean) | null> | undefined;
  readonly setOpen: (open: boolean) => void;
  readonly openOverlayMode: (mode: SearchOverlayMode) => void;
  readonly clearOpenIntent: () => void;
}) {
  const composerHandleRef = useComposerHandleContext();
  const usesOnScreenKeyboard = useOnScreenKeyboard();
  const localFocusedBeforeOpenRef = useRef<HTMLElement | null>(null);
  const lastFocusedBeforeOpenRef = props.restoreFocusRef ?? localFocusedBeforeOpenRef;
  const openRef = useLatestRef(props.open);
  const wasOpenRef = useRef(props.open);
  const [prevOpenForSession, setPrevOpenForSession] = useState(props.open);
  const [openSession, setOpenSession] = useState(0);
  if (props.open !== prevOpenForSession) {
    setPrevOpenForSession(props.open);
    if (props.open) {
      setOpenSession((current) => current + 1);
    }
  }

  // Track the last focused control outside the palette while closed when not
  // already tracked by `CommandPaletteLoader`.
  useEffect(() => {
    if (props.open || props.restoreFocusRef !== undefined) return;
    const recordFocus = (target: EventTarget | null) => {
      if (openRef.current) return;
      if (
        target instanceof HTMLElement &&
        target !== document.body &&
        target !== document.documentElement &&
        target.closest('[data-command-palette="true"]') === null
      ) {
        lastFocusedBeforeOpenRef.current = target;
      }
    };
    recordFocus(document.activeElement);
    const onFocusIn = (event: FocusEvent) => recordFocus(event.target);
    document.addEventListener("focusin", onFocusIn, true);
    return () => document.removeEventListener("focusin", onFocusIn, true);
  }, [lastFocusedBeforeOpenRef, props.open, props.restoreFocusRef]);

  // Runs after close once Base UI releases `aria-hidden` and `modalInert`
  // removes `inert` from `#root`, so programmatic `.focus()` never gets
  // swallowed by an inert ancestor or dropped onto `document.body`.
  useEffect(() => {
    const restoreFocus = () => {
      syncAriaHiddenInert();
      // If executing a command already focused a new dialog or control, keep it.
      if (isActiveFocusInDocumentContent()) return true;

      const previousFocus = lastFocusedBeforeOpenRef.current;
      // Restore the exact invoking control (WAI-ARIA APG Dialog pattern) as soon
      // as it is interactive — including controls inside an underlying portaled
      // Sheet (such as the mobile sidebar) while `#root` intentionally stays inert.
      if (previousFocus && !previousFocus.isContentEditable) {
        if (
          previousFocus.isConnected &&
          previousFocus.closest('[inert], [aria-hidden="true"]') !== null
        ) {
          return false;
        }
        if (focusElementIfAvailable(previousFocus)) {
          return true;
        }
      }

      // Wait for `#root` to finish releasing `inert` / `aria-hidden` before
      // falling back to Lexical's async `focusAtEnd()` so a momentarily inert
      // trigger never falls through and steals focus into the composer.
      const appRoot = document.getElementById("root");
      if (appRoot && (appRoot.inert || appRoot.getAttribute("aria-hidden") === "true")) {
        // An underlying portaled modal (e.g. mobile navigation Sheet) is still
        // active above `#root`. If `previousFocus` was unmounted, focus a live
        // control inside that active modal instead of stranding on `document.body`.
        const activeModal = Array.from(
          document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]'),
        ).find(
          (dialog) =>
            !dialog.inert &&
            dialog.getAttribute("aria-hidden") !== "true" &&
            dialog.getAttribute("data-command-palette") !== "true" &&
            !dialog.hasAttribute("data-closed") &&
            !dialog.hasAttribute("data-ending-style"),
        );
        if (activeModal) {
          const modalCandidates = activeModal.querySelectorAll<HTMLElement>(
            'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
          );
          for (const candidate of modalCandidates) {
            if (focusElementIfAvailable(candidate)) return true;
          }
        }
        return false;
      }

      // Only route through Lexical's `focusAtEnd` first if the palette was opened
      // from inside the composer itself.
      if (previousFocus?.isContentEditable) {
        if (
          shouldRestoreComposerFocus({ previewFocused: isPreviewFocused(), usesOnScreenKeyboard })
        ) {
          composerHandleRef?.current?.focusAtEnd();
          if (isActiveFocusInDocumentContent()) return true;
        }
      }

      if (
        shouldRestoreComposerFocus({ previewFocused: isPreviewFocused(), usesOnScreenKeyboard })
      ) {
        composerHandleRef?.current?.focusAtEnd();
        if (isActiveFocusInDocumentContent()) return true;
      }

      const candidates = document.querySelectorAll<HTMLElement>(
        'main button:not([disabled]), main a[href], main [tabindex]:not([tabindex="-1"]), [data-slot="sidebar"] button:not([disabled]), button:not([disabled])',
      );
      for (const candidate of candidates) {
        if (focusElementIfAvailable(candidate)) return true;
      }
      return false;
    };

    if (props.restoreFocusOnCompleteRef) {
      props.restoreFocusOnCompleteRef.current = restoreFocus;
    }

    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = props.open;
    if (!wasOpen || props.open) return;

    return restoreFocusWhenBackgroundInteractive(restoreFocus);
  }, [
    composerHandleRef,
    lastFocusedBeforeOpenRef,
    props.open,
    props.restoreFocusOnCompleteRef,
    usesOnScreenKeyboard,
  ]);

  // Synchronously clear any stale `inert` from an aborted close transition and
  // guarantee keyboard focus enters the palette input immediately on reopen
  // (including `Escape` -> immediate `Enter` before the exit animation finishes).
  useLayoutEffect(() => {
    if (!props.open) return;
    let cancelled = false;
    let rafId: number | null = null;
    const ensurePaletteInputFocused = () => {
      if (cancelled || !openRef.current) return;
      syncAriaHiddenInert();
      const dialog = document.querySelector<HTMLElement>('[data-command-palette="true"]');
      if (!dialog) return;
      if (dialog.inert) {
        dialog.inert = false;
      }
      if (dialog.contains(document.activeElement)) return;
      const target =
        dialog.querySelector<HTMLElement>(
          'input:not([disabled]), textarea:not([disabled]), [contenteditable="true"]',
        ) ?? dialog;
      target.focus({ preventScroll: true });
    };

    ensurePaletteInputFocused();
    queueMicrotask(ensurePaletteInputFocused);
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(() => {
        rafId = null;
        ensurePaletteInputFocused();
      });
    }
    return () => {
      cancelled = true;
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
    };
  }, [openSession, props.mode, props.open]);

  // Keep `<CommandDialogPopup>` mounted under Base UI's `<CommandDialog>` so
  // `useTransitionStatus` / `useOpenChangeComplete` cleanly unmount the portal
  // when closing finishes rather than stranding `data-ending-style` across reopens.
  return (
    <CommandDialogPopup
      aria-label={
        props.mode === "files"
          ? "File picker"
          : props.mode === "content"
            ? "Search project contents"
            : "Command palette"
      }
      className={cn("overflow-hidden p-0", props.mode === "content" && "h-105")}
      data-command-palette="true"
      data-controlled-open={props.open ? "true" : "false"}
      data-palette-mode={props.mode}
      data-testid="command-palette"
      // Handled deterministically in the post-close effect above once
      // `syncAriaHiddenInert` has un-inerted `#root`.
      finalFocus={() => false}
      onBackdropPointerDown={() => {
        props.setOpen(false);
      }}
    >
      {props.mode === "files" ? (
        <ProjectFilePicker key={openSession} setOpen={props.setOpen} />
      ) : props.mode === "content" ? (
        <ProjectContentSearchDialog key={openSession} onOpenChange={props.setOpen} />
      ) : (
        <OpenCommandPaletteDialog
          key={openSession}
          onRenameAgent={props.onRenameAgent}
          openIntent={props.openIntent}
          setOpen={props.setOpen}
          openOverlayMode={props.openOverlayMode}
          clearOpenIntent={props.clearOpenIntent}
        />
      )}
    </CommandDialogPopup>
  );
}

function OpenCommandPaletteDialog(props: {
  readonly onRenameAgent: (target: AgentRenameTarget) => void;
  readonly openIntent: CommandPaletteOpenIntent | null;
  readonly setOpen: (open: boolean) => void;
  readonly openOverlayMode: (mode: SearchOverlayMode) => void;
  readonly clearOpenIntent: () => void;
}) {
  const { clearOpenIntent, openIntent, openOverlayMode, setOpen } = props;
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const isActionsOnly = deferredQuery.startsWith(">");
  const [highlightedItemValue, setHighlightedItemValue] = useState<string | null>(null);
  const clientSettings = useClientSettings();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { activeDraftThread, activeThread, defaultProjectRef, handleNewThread } =
    useHandleNewThread();
  const projects = useListedProjects();
  const allProjects = useProjects();
  const threads = useThreadShells();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const providers = useAtomValue(primaryServerProvidersAtom);
  const [viewStack, setViewStack] = useState<CommandPaletteView[]>([]);
  const currentView = viewStack.at(-1) ?? null;
  const [browseNavigation] = useState(() => createBrowseNavigationCoordinator());

  useEffect(
    () => () => {
      browseNavigation.invalidate();
    },
    [browseNavigation],
  );

  const projectCwdById = useMemo(
    () =>
      new Map<ProjectId, string>(projects.map((project) => [project.id, project.workspaceRoot])),
    [projects],
  );
  const currentProjectEnvironmentId =
    activeThread?.environmentId ?? activeDraftThread?.environmentId ?? null;
  const currentProjectId = activeThread?.projectId ?? activeDraftThread?.projectId ?? null;
  const currentProjectCwd = currentProjectId
    ? (projectCwdById.get(currentProjectId) ?? null)
    : null;

  const pushPaletteView = useCallback(
    (view: CommandPaletteView): void => {
      browseNavigation.invalidate();
      setViewStack((previousViews) => [
        ...previousViews,
        {
          addonIcon: view.addonIcon,
          groups: view.groups,
          ...(view.initialQuery ? { initialQuery: view.initialQuery } : {}),
        },
      ]);
      setHighlightedItemValue(null);
      setQuery(view.initialQuery ?? "");
    },
    [browseNavigation],
  );

  const addProject = useCommandPaletteAddProject({
    query,
    setQuery,
    highlightedItemValue,
    setHighlightedItemValue,
    pushPaletteView,
    setOpen,
    browseNavigation,
    environments,
    primaryEnvironmentId,
    projects,
    threads,
    providers,
    sidebarThreadSortOrder: clientSettings.sidebarThreadSortOrder,
    currentProjectEnvironmentId,
    currentProjectCwd,
    handleNewThread,
  });

  const paletteItems = useCommandPaletteItems({
    onRenameAgent: props.onRenameAgent,
    openOverlayMode,
    currentView,
    deferredQuery,
    isActionsOnly,
    clientSettings,
    environments,
    primaryEnvironmentId,
    projects,
    allProjects,
    threads,
    activeThread,
    activeDraftThread,
    defaultProjectRef,
    handleNewThread,
    currentProjectId,
    defaultAddProjectEnvironmentId: addProject.defaultAddProjectEnvironmentId,
    wslAddProjectEnvironmentOption: addProject.wslAddProjectEnvironmentOption,
    openAddProjectFlow: addProject.openAddProjectFlow,
    startAddProjectBrowse: addProject.startAddProjectBrowse,
  });

  function pushView(item: CommandPaletteSubmenuItem): void {
    pushPaletteView({
      addonIcon: item.addonIcon,
      groups: item.groups,
      ...(item.initialQuery ? { initialQuery: item.initialQuery } : {}),
    });
  }

  function popView(): void {
    browseNavigation.invalidate();
    addProject.resetCloneFlow();
    if (viewStack.length <= 1) {
      addProject.resetEnvironmentId();
    }
    setViewStack((previousViews) => previousViews.slice(0, -1));
    setHighlightedItemValue(null);
    setQuery("");
  }

  function handleQueryChange(nextQuery: string): void {
    browseNavigation.invalidate();
    setHighlightedItemValue(null);
    setQuery(nextQuery);
    if (nextQuery === "" && currentView?.initialQuery) {
      popView();
    }
  }

  useLayoutEffect(() => {
    if (openIntent?.kind !== "add-project") {
      return;
    }
    clearOpenIntent();
    addProject.openAddProjectFlow();
  }, [addProject.openAddProjectFlow, clearOpenIntent, openIntent]);

  useLayoutEffect(() => {
    if (openIntent?.kind !== "new-thread-in" || paletteItems.projectThreadItems.length === 0) {
      return;
    }
    clearOpenIntent();
    browseNavigation.invalidate();
    addProject.resetCloneFlow();
    setViewStack([]);
    setQuery("");
    const currentPrefix =
      currentProjectEnvironmentId && currentProjectId
        ? `new-thread-in:${currentProjectEnvironmentId}:${currentProjectId}`
        : null;
    const prioritized = currentPrefix
      ? [
          ...paletteItems.projectThreadItems.filter((item) => item.value === currentPrefix),
          ...paletteItems.projectThreadItems.filter((item) => item.value !== currentPrefix),
        ]
      : paletteItems.projectThreadItems;
    pushPaletteView({
      addonIcon: <SquarePenIcon className={ADDON_ICON_CLASS} />,
      groups: [
        {
          value: "projects",
          label: "Projects",
          items: enumerateCommandPaletteItems(prioritized),
        },
      ],
    });
  }, [
    addProject.resetCloneFlow,
    browseNavigation,
    clearOpenIntent,
    currentProjectEnvironmentId,
    currentProjectId,
    openIntent,
    paletteItems.projectThreadItems,
    pushPaletteView,
  ]);

  const paletteMode = getCommandPaletteMode({ currentView, isBrowsing: addProject.isBrowsing });
  const activeGroups =
    addProject.resolveSourceSelectionGroups(currentView) ??
    currentView?.groups ??
    paletteItems.rootGroups;

  const filteredGroups = filterCommandPaletteGroups({
    activeGroups,
    query: deferredQuery,
    isInSubmenu: currentView !== null,
    projectSearchItems: paletteItems.projectSearchItems,
    threadSearchItems: paletteItems.allThreadItems,
    archivedThreadSearchItems: paletteItems.archivedThreadSearchItems,
    settingsSearchItems: paletteItems.settingsSearchItems,
  });

  let displayedGroups: CommandPaletteView["groups"] = filteredGroups;
  if (addProject.addProjectCloneFlow?.step === "repository") {
    displayedGroups = [];
  } else if (addProject.addProjectCloneFlow?.step === "confirm") {
    displayedGroups = addProject.relativePathNeedsActiveProject
      ? []
      : addProject.cloneDestinationBrowseGroups;
  } else if (addProject.isBrowsing) {
    displayedGroups = addProject.relativePathNeedsActiveProject ? [] : addProject.browseGroups;
  }

  const inputPlaceholder =
    remoteProjectInputPlaceholder(addProject.addProjectCloneFlow) ??
    getCommandPaletteInputPlaceholder(paletteMode);
  const isSubmenu = paletteMode === "submenu" || paletteMode === "submenu-browse";
  const useMetaForMod = isMacPlatform(navigator.platform);
  const submitModifierLabel = useMetaForMod ? "\u2318" : "Ctrl";
  const addShortcutLabel = addProject.hasHighlightedBrowseItem
    ? `${submitModifierLabel} Enter`
    : "Enter";

  function isPrimaryModifierPressed(event: KeyboardEvent<HTMLInputElement>): boolean {
    return useMetaForMod ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    const command = resolveShortcutCommand(event, keybindings, {
      platform: navigator.platform,
      context: { modelPickerOpen: false },
    });
    if (threadJumpIndexFromCommand(command ?? "") !== null) {
      const matchingItem = displayedGroups
        .flatMap((group) => group.items)
        .find((item) => item.shortcutCommand === command);
      if (matchingItem) {
        event.preventDefault();
        event.stopPropagation();
        executeItem(matchingItem);
        return;
      }
    }

    if (addProject.addProjectCloneFlow?.step === "repository" && event.key === "Enter") {
      event.preventDefault();
      void addProject.submitAddProjectCloneFlow();
      return;
    }

    const shouldSubmitBrowsePath =
      addProject.canSubmitBrowsePath &&
      event.key === "Enter" &&
      (!addProject.hasHighlightedBrowseItem || isPrimaryModifierPressed(event));

    if (shouldSubmitBrowsePath) {
      event.preventDefault();
      if (addProject.isCloneDestinationStep) {
        void addProject.submitAddProjectCloneFlow(addProject.resolvedAddProjectPath);
      } else {
        void addProject.handleAddProject(addProject.resolvedAddProjectPath);
      }
      return;
    }

    if (event.key === "Backspace" && query === "" && isSubmenu) {
      event.preventDefault();
      popView();
    }
  }

  function executeItem(item: CommandPaletteActionItem | CommandPaletteSubmenuItem): void {
    if (item.disabled) {
      return;
    }

    if (item.kind === "submenu") {
      pushView(item);
      return;
    }

    if (!item.keepOpen) {
      setOpen(false);
    }

    void item.run().catch((error: unknown) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Unable to run command",
          description: error instanceof Error ? error.message : "An unexpected error occurred.",
        }),
      );
    });
  }

  const inputAccessory =
    addProject.addProjectCloneFlow?.step === "repository" || addProject.isBrowsing ? (
      <CommandPaletteInputAccessory
        addProjectCloneFlow={addProject.addProjectCloneFlow}
        isBrowsing={addProject.isBrowsing}
        remoteProjectButtonLabel={addProject.remoteProjectButtonLabel}
        canSubmitRemoteProjectFlow={addProject.canSubmitRemoteProjectFlow}
        isRemoteProjectPending={addProject.isRemoteProjectPending}
        hasHighlightedBrowseItem={addProject.hasHighlightedBrowseItem}
        submitActionLabel={addProject.submitActionLabel}
        addShortcutLabel={addShortcutLabel}
        submitModifierLabel={submitModifierLabel}
        canBrowseEnvironmentCreateProject={addProject.canBrowseEnvironmentCreateProject}
        relativePathNeedsActiveProject={addProject.relativePathNeedsActiveProject}
        isCloneDestinationStep={addProject.isCloneDestinationStep}
        onSubmitRepository={() => {
          void addProject.submitAddProjectCloneFlow();
        }}
        onSubmitBrowse={() => {
          if (addProject.relativePathNeedsActiveProject) {
            return;
          }
          if (addProject.isCloneDestinationStep) {
            void addProject.submitAddProjectCloneFlow(addProject.resolvedAddProjectPath);
          } else {
            void addProject.handleAddProject(addProject.resolvedAddProjectPath);
          }
        }}
      />
    ) : null;

  const footerActionLabel =
    addProject.addProjectCloneFlow?.step === "repository"
      ? (addProject.remoteProjectButtonLabel ?? "Continue")
      : !addProject.canSubmitBrowsePath || addProject.hasHighlightedBrowseItem
        ? "Select"
        : undefined;

  const footerTrailing = addProject.canOpenProjectFromFileManager ? (
    <Button
      variant="ghost"
      size="xs"
      className="h-auto px-2 text-muted-foreground text-xs hover:bg-transparent hover:text-foreground"
      disabled={addProject.isPickingProjectFolder}
      onClick={() => {
        void addProject.handleOpenProjectFromFileManager();
      }}
    >
      {`Open in ${addProject.fileManagerName}`}
    </Button>
  ) : null;

  return (
    <CommandPaletteContent
      key={`${viewStack.length}-${addProject.browseGeneration}-${addProject.isBrowsing}-${addProject.addProjectCloneFlow?.step ?? "none"}`}
      aria-label="Command palette"
      autoHighlight={
        addProject.isBrowsing || addProject.isRemoteProjectCloneFlow ? false : "always"
      }
      footerActionLabel={footerActionLabel}
      footerTrailing={footerTrailing}
      inputAccessory={inputAccessory}
      onClose={() => setOpen(false)}
      inputProps={{
        // The submit button is absolutely positioned over the field, so the
        // inner input must reserve enough room for the full action label.
        className: cn(
          isSubmenu &&
            "*:data-[slot=autocomplete-input]:ps-11! md:*:data-[slot=autocomplete-input]:ps-9!",
          addProject.addProjectCloneFlow?.step === "repository"
            ? "*:data-[slot=autocomplete-input]:pe-32!"
            : addProject.isBrowsing
              ? browseInputEndPaddingClass({
                  willCreateProjectPath: addProject.willCreateProjectPath,
                  hasHighlightedBrowseItem: addProject.hasHighlightedBrowseItem,
                })
              : undefined,
        ),
        placeholder: inputPlaceholder,
        wrapperClassName: isSubmenu
          ? "[&_[data-slot=autocomplete-start-addon]]:pointer-events-auto"
          : undefined,
        ...(isSubmenu
          ? {
              startAddon: (
                <button
                  type="button"
                  className="-ms-1.5 inline-flex size-6 max-md:-ms-1.5 max-md:size-8 pointer-coarse:size-8 cursor-pointer items-center justify-center rounded-sm text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  aria-label="Back"
                  onClick={popView}
                >
                  <ArrowLeftIcon className="size-4" />
                </button>
              ),
            }
          : addProject.isBrowsing
            ? { startAddon: <FolderPlusIcon /> }
            : {}),
        onKeyDown: handleKeyDown,
      }}
      mode="none"
      onItemHighlighted={(value) => {
        setHighlightedItemValue(typeof value === "string" ? value : null);
      }}
      onValueChange={handleQueryChange}
      panelClassName="max-h-[min(28rem,70vh)]"
      showBackHint={isSubmenu}
      value={query}
    >
      {addProject.remoteProjectContext ? (
        <CommandPaletteRemoteProjectHeader remoteProjectContext={addProject.remoteProjectContext} />
      ) : null}
      <CommandPaletteResults
        groups={displayedGroups}
        highlightedItemValue={highlightedItemValue}
        isActionsOnly={isActionsOnly}
        keybindings={keybindings}
        onExecuteItem={executeItem}
        {...(addProject.addProjectCloneFlow?.step === "repository"
          ? {
              emptyStateMessage:
                addProject.addProjectCloneFlow.source === "url"
                  ? "Enter a Git clone URL and press Enter to continue."
                  : "Enter a repository path and press Enter to look it up.",
            }
          : addProject.addProjectCloneFlow?.step === "confirm"
            ? { emptyStateMessage: "Choose a destination path and press Enter to clone." }
            : addProject.relativePathNeedsActiveProject
              ? { emptyStateMessage: "Relative paths require an active project." }
              : addProject.willCreateProjectPath
                ? {
                    emptyStateMessage: "Press Enter to create this folder and add it as a project.",
                  }
                : paletteItems.isThreadSearchPending
                  ? { emptyStateMessage: "Searching your chats…" }
                  : {})}
      />
    </CommandPaletteContent>
  );
}
