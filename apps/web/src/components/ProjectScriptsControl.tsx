import type {
  EnvironmentId,
  ProjectScript,
  ProjectScriptIcon,
  ResolvedKeybindingsConfig,
  T3ProjectFileScript,
  ThreadId,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  BugIcon,
  ChevronDownIcon,
  DownloadIcon,
  FlaskConicalIcon,
  HammerIcon,
  ListChecksIcon,
  PlayIcon,
  PlusIcon,
  SettingsIcon,
  SparklesIcon,
  WrenchIcon,
  ZapIcon,
} from "lucide-react";
import React, { type FormEvent, type KeyboardEvent, useCallback, useMemo, useState } from "react";

import { useIsMobile } from "~/hooks/useMediaQuery";
import { useT3ProjectFileScripts } from "~/hooks/useT3ProjectFileScripts";
import { cn } from "~/lib/utils";

import {
  keybindingValueForCommand,
  decodeProjectScriptKeybindingRule,
} from "~/lib/projectScriptKeybindings";
import { keybindingFromKeyboardEvent } from "~/components/settings/KeybindingsSettings.logic";
import {
  commandForProjectScript,
  nextProjectScriptId,
  primaryProjectScript,
} from "~/projectScripts";
import { shortcutLabelForCommand } from "~/keybindings";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "./ui/alert-dialog";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Group } from "./ui/group";
import { handleRovingTabListKeyDown } from "./ui/rovingTablist";
import {
  TOOLBAR_CONTROL_SQUARE_UNTIL_LABEL,
  ToolbarControl,
  ToolbarControlSeparator,
} from "./ui/toolbar-control";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuShortcut,
  MenuTrigger,
} from "./ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "./ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { Switch } from "./ui/switch";
import { Textarea } from "./ui/textarea";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

const SCRIPT_ICONS: Array<{ id: ProjectScriptIcon; label: string }> = [
  { id: "play", label: "Play" },
  { id: "test", label: "Test" },
  { id: "lint", label: "Lint" },
  { id: "configure", label: "Configure" },
  { id: "build", label: "Build" },
  { id: "debug", label: "Debug" },
];

function ScriptIcon({
  icon,
  className = "size-3.5",
}: {
  icon: ProjectScriptIcon;
  className?: string;
}) {
  if (icon === "test") return <FlaskConicalIcon className={className} />;
  if (icon === "lint") return <ListChecksIcon className={className} />;
  if (icon === "configure") return <WrenchIcon className={className} />;
  if (icon === "build") return <HammerIcon className={className} />;
  if (icon === "debug") return <BugIcon className={className} />;
  return <PlayIcon className={className} />;
}

export interface NewProjectScriptInput {
  name: string;
  command: string;
  icon: ProjectScriptIcon;
  runOnWorktreeCreate: boolean;
  /** The agent runs this before finishing a turn that edited files. */
  checkBeforeDone: boolean;
  keybinding: string | null;
  /** Optional URL to open in the in-app preview when this script runs. */
  previewUrl: string | null;
  /** When true, automatically open the preview panel pointed at `previewUrl`. */
  autoOpenPreview: boolean;
}

export type ProjectScriptActionResult = AtomCommandResult<void, unknown>;

/** The Add Action dialog's AI tab: an agent in one of these chats saves the action. */
export interface ProjectActionAgentRequest {
  /** This chat first, then its open side chats. */
  readonly chats: ReadonlyArray<{ readonly threadId: ThreadId; readonly title: string }>;
  /** Sends the request to the chat; resolves false when it could not be sent. */
  readonly onAsk: (input: {
    readonly request: string;
    readonly threadId: ThreadId;
  }) => Promise<boolean>;
}

const NO_FILE_SCRIPTS: ReadonlyArray<T3ProjectFileScript> = [];

export function refreshFileScriptsForMenu(open: boolean, refresh?: () => void): void {
  if (open) refresh?.();
}

interface ProjectScriptsControlProps {
  scripts: ReadonlyArray<ProjectScript>;
  /** Scripts declared in the project's checked-in t3.json, offered for import. */
  fileScripts?: ReadonlyArray<T3ProjectFileScript>;
  /** Re-read t3.json before showing imports that may have changed outside the client. */
  onRefreshFileScripts?: () => void;
  keybindings: ResolvedKeybindingsConfig;
  preferredScriptId?: string | null;
  onRunScript: (script: ProjectScript) => void;
  onAddScript: (input: NewProjectScriptInput) => Promise<ProjectScriptActionResult>;
  onUpdateScript: (
    scriptId: string,
    input: NewProjectScriptInput,
  ) => Promise<ProjectScriptActionResult>;
  onDeleteScript: (scriptId: string) => Promise<ProjectScriptActionResult>;
  /** Offers the AI tab when given and there is a chat to ask. */
  agentRequest?: ProjectActionAgentRequest | undefined;
  /** Compact sizing for dense headers (28px mobile trigger, icon-only desktop below 2xl). */
  compact?: boolean;
}

/** The same saved actions and t3.json imports in every workspace header. */
export function ProjectScriptsControlForProject({
  environmentId,
  cwd,
  ...props
}: Omit<ProjectScriptsControlProps, "fileScripts" | "onRefreshFileScripts"> & {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
}) {
  const fileScriptsQuery = useT3ProjectFileScripts(environmentId, cwd);
  return (
    <ProjectScriptsControl
      {...props}
      fileScripts={fileScriptsQuery.scripts}
      onRefreshFileScripts={fileScriptsQuery.refresh}
    />
  );
}

export default function ProjectScriptsControl({
  scripts,
  fileScripts = NO_FILE_SCRIPTS,
  onRefreshFileScripts,
  keybindings,
  preferredScriptId = null,
  onRunScript,
  onAddScript,
  onUpdateScript,
  onDeleteScript,
  agentRequest,
  compact = false,
}: ProjectScriptsControlProps) {
  const isMobile = useIsMobile();
  const addScriptFormId = React.useId();
  const askAgentFormId = React.useId();
  const [addMode, setAddMode] = useState<"manual" | "ai">("manual");
  const [agentPrompt, setAgentPrompt] = useState("");
  const [agentThreadId, setAgentThreadId] = useState<ThreadId | null>(null);
  const [askingAgent, setAskingAgent] = useState(false);
  const [editingScriptId, setEditingScriptId] = useState<string | null>(null);
  const [actionsMenuOpen, setActionsMenuOpen] = useState({
    scripts: false,
    imports: false,
  });
  const [dialogOpen, setDialogOpen] = useState(false);
  const [name, setName] = useState("");
  const [command, setCommand] = useState("");
  const [icon, setIcon] = useState<ProjectScriptIcon>("play");
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const [runOnWorktreeCreate, setRunOnWorktreeCreate] = useState(false);
  const [checkBeforeDone, setCheckBeforeDone] = useState(false);
  const [keybinding, setKeybinding] = useState("");
  const [previewUrl, setPreviewUrl] = useState("");
  const [autoOpenPreview, setAutoOpenPreview] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);

  const primaryScript = useMemo(() => {
    if (preferredScriptId) {
      const preferred = scripts.find((script) => script.id === preferredScriptId);
      if (preferred) return preferred;
    }
    return primaryProjectScript(scripts);
  }, [preferredScriptId, scripts]);
  const importableScripts = useMemo(
    () =>
      fileScripts.filter(
        (fileScript) =>
          !scripts.some(
            (script) =>
              script.command === fileScript.command ||
              script.name.toLowerCase() === fileScript.name.toLowerCase(),
          ),
      ),
    [fileScripts, scripts],
  );
  const isEditing = editingScriptId !== null;
  const agentChats = agentRequest?.chats ?? [];
  const canAskAgent = !isEditing && agentChats.length > 0;
  const showAgentForm = canAskAgent && addMode === "ai";
  const selectedAgentThreadId =
    agentChats.find((chat) => chat.threadId === agentThreadId)?.threadId ??
    agentChats[0]?.threadId ??
    null;
  const dropdownItemClassName =
    "data-highlighted:bg-transparent data-highlighted:text-foreground hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground data-highlighted:hover:bg-accent data-highlighted:hover:text-accent-foreground data-highlighted:focus-visible:bg-accent data-highlighted:focus-visible:text-accent-foreground";

  const setScriptMenuOpen = (kind: "scripts" | "imports", open: boolean) => {
    refreshFileScriptsForMenu(open, onRefreshFileScripts);
    setActionsMenuOpen(
      kind === "scripts" ? { scripts: open, imports: false } : { scripts: false, imports: open },
    );
  };

  const captureKeybinding = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Tab") return;
    event.preventDefault();
    if (event.key === "Backspace" || event.key === "Delete") {
      setKeybinding("");
      return;
    }
    const next = keybindingFromKeyboardEvent(event, navigator.platform);
    if (!next) return;
    setKeybinding(next);
  };

  const submitAddScript = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedName = name.trim();
    const trimmedCommand = command.trim();
    if (trimmedName.length === 0) {
      setValidationError("Name is required.");
      return;
    }
    if (trimmedCommand.length === 0) {
      setValidationError("Command is required.");
      return;
    }

    setValidationError(null);
    let payload: NewProjectScriptInput;
    try {
      const scriptIdForValidation =
        editingScriptId ??
        nextProjectScriptId(
          trimmedName,
          scripts.map((script) => script.id),
        );
      const keybindingRule = decodeProjectScriptKeybindingRule({
        keybinding,
        command: commandForProjectScript(scriptIdForValidation),
      });
      const trimmedPreviewUrl = previewUrl.trim();
      payload = {
        name: trimmedName,
        command: trimmedCommand,
        icon,
        runOnWorktreeCreate,
        checkBeforeDone,
        keybinding: keybindingRule?.key ?? null,
        previewUrl: trimmedPreviewUrl.length > 0 ? trimmedPreviewUrl : null,
        autoOpenPreview: trimmedPreviewUrl.length > 0 ? autoOpenPreview : false,
      } satisfies NewProjectScriptInput;
    } catch (error) {
      setValidationError(error instanceof Error ? error.message : "Failed to save action.");
      return;
    }

    const result = editingScriptId
      ? await onUpdateScript(editingScriptId, payload)
      : await onAddScript(payload);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setValidationError(error instanceof Error ? error.message : "Failed to save action.");
      }
      return;
    }
    setDialogOpen(false);
    setIconPickerOpen(false);
  };

  const submitAskAgent = async (event: FormEvent) => {
    event.preventDefault();
    const request = agentPrompt.trim();
    if (request.length === 0) {
      setValidationError("Say what the action should do.");
      return;
    }
    if (!agentRequest || selectedAgentThreadId === null || askingAgent) return;
    setValidationError(null);
    setAskingAgent(true);
    try {
      const sent = await agentRequest.onAsk({ request, threadId: selectedAgentThreadId });
      if (!sent) {
        setValidationError("Could not send the request to that chat.");
        return;
      }
      setDialogOpen(false);
    } finally {
      setAskingAgent(false);
    }
  };

  const openAddDialog = () => {
    setAddMode("manual");
    setAgentPrompt("");
    setAgentThreadId(null);
    setEditingScriptId(null);
    setName("");
    setCommand("");
    setIcon("play");
    setIconPickerOpen(false);
    setRunOnWorktreeCreate(false);
    setCheckBeforeDone(false);
    setKeybinding("");
    setPreviewUrl("");
    setAutoOpenPreview(false);
    setValidationError(null);
    setDialogOpen(true);
  };

  const openEditDialog = (script: ProjectScript) => {
    setActionsMenuOpen({ scripts: false, imports: false });
    setEditingScriptId(script.id);
    setName(script.name);
    setCommand(script.command);
    setIcon(script.icon);
    setIconPickerOpen(false);
    setRunOnWorktreeCreate(script.runOnWorktreeCreate);
    setCheckBeforeDone(script.checkBeforeDone ?? false);
    setKeybinding(keybindingValueForCommand(keybindings, commandForProjectScript(script.id)) ?? "");
    setPreviewUrl(script.previewUrl ?? "");
    setAutoOpenPreview(script.autoOpenPreview ?? false);
    setValidationError(null);
    setDialogOpen(true);
  };

  const confirmDeleteScript = useCallback(() => {
    if (!editingScriptId) return;
    setDeleteConfirmOpen(false);
    setDialogOpen(false);
    void onDeleteScript(editingScriptId);
  }, [editingScriptId, onDeleteScript]);

  const importFileScript = async (fileScript: T3ProjectFileScript) => {
    const payload: NewProjectScriptInput = {
      name: fileScript.name,
      command: fileScript.command,
      icon: fileScript.icon ?? "play",
      runOnWorktreeCreate: fileScript.runOnWorktreeCreate ?? false,
      checkBeforeDone: fileScript.checkBeforeDone ?? false,
      keybinding: null,
      previewUrl: fileScript.previewUrl ?? null,
      autoOpenPreview: fileScript.previewUrl ? (fileScript.autoOpenPreview ?? false) : false,
    };
    const result = await onAddScript(payload);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      // Surface the failure through the regular add dialog, prefilled so the
      // user can adjust and retry.
      const error = squashAtomCommandFailure(result);
      setEditingScriptId(null);
      setName(payload.name);
      setCommand(payload.command);
      setIcon(payload.icon);
      setIconPickerOpen(false);
      setRunOnWorktreeCreate(payload.runOnWorktreeCreate);
      setCheckBeforeDone(payload.checkBeforeDone);
      setKeybinding("");
      setPreviewUrl(payload.previewUrl ?? "");
      setAutoOpenPreview(payload.autoOpenPreview);
      setValidationError(error instanceof Error ? error.message : "Failed to import action.");
      setDialogOpen(true);
    }
  };

  const importMenuItems = importableScripts.length > 0 && (
    <>
      {primaryScript && <MenuSeparator />}
      <MenuGroup>
        <MenuGroupLabel>From t3.json</MenuGroupLabel>
        {importableScripts.map((fileScript) => (
          <MenuItem
            key={`${fileScript.name} ${fileScript.command}`}
            className={dropdownItemClassName}
            onClick={() => void importFileScript(fileScript)}
          >
            <ScriptIcon icon={fileScript.icon ?? "play"} className="size-4" />
            <span className="truncate">{fileScript.name}</span>
            <MenuShortcut className="ms-auto">
              <DownloadIcon className="size-3.5" aria-label="Import" />
            </MenuShortcut>
          </MenuItem>
        ))}
      </MenuGroup>
    </>
  );

  const scriptsMenuPopup = (
    <MenuPopup align="end">
      {scripts.map((script) => {
        const shortcutLabel = shortcutLabelForCommand(
          keybindings,
          commandForProjectScript(script.id),
        );
        return (
          <div key={script.id} className="group flex min-w-0 items-center gap-0.5">
            <MenuItem
              className={`min-w-0 flex-1 ${dropdownItemClassName}`}
              onClick={() => onRunScript(script)}
            >
              <ScriptIcon icon={script.icon} className="size-4" />
              <span className="truncate">
                {script.runOnWorktreeCreate
                  ? `${script.name} (setup)`
                  : script.checkBeforeDone
                    ? `${script.name} (check)`
                    : script.name}
              </span>
              {shortcutLabel ? <MenuShortcut>{shortcutLabel}</MenuShortcut> : null}
            </MenuItem>
            <MenuItem
              aria-label={`Edit ${script.name}`}
              title={`Edit ${script.name}`}
              className="inline-flex size-7 min-h-7 max-md:min-h-7 pointer-coarse:min-h-7 sm:min-h-7 sm:pointer-coarse:min-h-7 shrink-0 cursor-pointer items-center justify-center rounded-sm p-0 text-muted-foreground hover:bg-accent hover:text-foreground data-highlighted:bg-accent data-highlighted:text-foreground"
              onClick={() => openEditDialog(script)}
            >
              <SettingsIcon className="size-3.5" />
            </MenuItem>
          </div>
        );
      })}
      {importMenuItems}
      <MenuItem className={dropdownItemClassName} onClick={openAddDialog}>
        <PlusIcon className="size-4" />
        Add action
      </MenuItem>
    </MenuPopup>
  );

  return (
    <>
      {primaryScript && !isMobile ? (
        <Group aria-label="Project scripts">
          <Tooltip>
            <TooltipTrigger
              render={
                <ToolbarControl
                  aria-label={`Run ${primaryScript.name}`}
                  className={compact ? "max-2xl:w-7 max-2xl:px-0" : undefined}
                  onClick={() => onRunScript(primaryScript)}
                />
              }
            >
              <ScriptIcon icon={primaryScript.icon} />
              <span
                className={
                  compact
                    ? "sr-only 2xl:not-sr-only 2xl:ml-0.5"
                    : "sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5"
                }
              >
                {primaryScript.name}
              </span>
            </TooltipTrigger>
            <TooltipPopup side="bottom">Run {primaryScript.name}</TooltipPopup>
          </Tooltip>
          <ToolbarControlSeparator
            className={compact ? "hidden 2xl:block" : "hidden @3xl/header-actions:block"}
          />
          <Menu
            highlightItemOnHover={false}
            open={actionsMenuOpen.scripts}
            onOpenChange={(open) => setScriptMenuOpen("scripts", open)}
          >
            <MenuTrigger render={<ToolbarControl size="icon-xs" aria-label="Script actions" />}>
              <ChevronDownIcon className="size-4" />
            </MenuTrigger>
            {scriptsMenuPopup}
          </Menu>
        </Group>
      ) : primaryScript ? (
        // On mobile widths, collapse the split run + chevron group into one
        // square menu trigger matching Git, overflow, and panel controls.
        <Menu
          highlightItemOnHover={false}
          open={actionsMenuOpen.scripts}
          onOpenChange={(open) => setScriptMenuOpen("scripts", open)}
        >
          <MenuTrigger
            render={
              <ToolbarControl
                aria-label="Actions"
                className={
                  compact
                    ? "h-7 w-7 min-h-7 min-w-7 max-md:h-7 max-md:w-7 max-md:min-w-7 max-sm:h-7 max-sm:w-7 max-sm:min-w-7 pointer-coarse:min-h-7 pointer-coarse:min-w-7 border-0 bg-transparent px-0"
                    : cn(
                        TOOLBAR_CONTROL_SQUARE_UNTIL_LABEL,
                        "max-sm:h-8 max-sm:w-8 max-sm:border-0 max-sm:bg-transparent max-sm:px-0",
                      )
                }
              />
            }
          >
            <span
              className={
                compact
                  ? "inline-flex size-7 items-center justify-center rounded-[8px] border border-[var(--line-strong)]"
                  : "max-sm:inline-flex max-sm:size-8 max-sm:items-center max-sm:justify-center max-sm:rounded-[9px] max-sm:border max-sm:border-[var(--line-strong)] sm:contents"
              }
            >
              <ScriptIcon icon={primaryScript.icon} />
            </span>
          </MenuTrigger>
          {scriptsMenuPopup}
        </Menu>
      ) : (
        <Menu
          highlightItemOnHover={false}
          open={actionsMenuOpen.imports}
          onOpenChange={(open) => setScriptMenuOpen("imports", open)}
        >
          <MenuTrigger
            render={
              <ToolbarControl
                aria-label="Actions"
                title={compact ? "Project actions" : undefined}
                className={
                  compact
                    ? "max-md:h-7 max-md:w-7 max-md:min-h-7 max-md:min-w-7 max-md:border-0 max-md:bg-transparent max-md:px-0 max-2xl:w-7 max-2xl:px-0 pointer-coarse:max-md:min-h-7 pointer-coarse:max-md:min-w-7"
                    : cn(
                        "max-md:w-8 max-md:px-0 max-sm:h-8 max-sm:w-8 max-sm:border-0 max-sm:bg-transparent max-sm:px-0",
                      )
                }
              />
            }
          >
            <span
              className={
                compact
                  ? "max-md:inline-flex max-md:size-7 max-md:items-center max-md:justify-center max-md:rounded-[8px] max-md:border max-md:border-[var(--line-strong)] md:contents"
                  : "max-sm:inline-flex max-sm:size-8 max-sm:items-center max-sm:justify-center max-sm:rounded-[9px] max-sm:border max-sm:border-[var(--line-strong)] sm:contents"
              }
            >
              <ZapIcon className="size-3.5" />
              <span
                className={
                  compact
                    ? "sr-only 2xl:not-sr-only 2xl:ml-0.5"
                    : "sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5"
                }
              >
                Actions
              </span>
              <ChevronDownIcon
                className={cn("size-3.5", compact ? "hidden 2xl:block" : "max-md:hidden")}
              />
            </span>
          </MenuTrigger>
          <MenuPopup align="end">
            {importMenuItems}
            <MenuItem className={dropdownItemClassName} onClick={openAddDialog}>
              <PlusIcon className="size-4" />
              Add action
            </MenuItem>
          </MenuPopup>
        </Menu>
      )}

      <Dialog
        onOpenChange={(open) => {
          setDialogOpen(open);
          if (!open) {
            setIconPickerOpen(false);
          }
        }}
        onOpenChangeComplete={(open) => {
          if (open) return;
          setEditingScriptId(null);
          setName("");
          setCommand("");
          setIcon("play");
          setRunOnWorktreeCreate(false);
          setKeybinding("");
          setPreviewUrl("");
          setAutoOpenPreview(false);
          setValidationError(null);
        }}
        open={dialogOpen}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{isEditing ? "Edit Action" : "Add Action"}</DialogTitle>
            <DialogDescription>
              Actions are project-scoped commands you can run from the top bar or keybindings.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {canAskAgent ? (
              <div
                role="tablist"
                aria-label="How to add the action"
                className="mb-4 grid grid-cols-2 gap-1 rounded-lg border border-border/70 p-1 dark:border-transparent dark:bg-white/[0.035]"
              >
                {(
                  [
                    { id: "manual", label: "Manual", icon: <PlusIcon className="size-3.5" /> },
                    { id: "ai", label: "AI", icon: <SparklesIcon className="size-3.5" /> },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    tabIndex={addMode === tab.id ? 0 : -1}
                    aria-selected={addMode === tab.id}
                    className={`flex h-8 items-center justify-center gap-1.5 rounded-md text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      addMode === tab.id
                        ? "bg-background text-foreground shadow-xs dark:bg-white/[0.08]"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                    onKeyDown={(event) =>
                      handleRovingTabListKeyDown({
                        event,
                        tabs: ["manual", "ai"] as const,
                        currentTab: addMode,
                        onSelect: (nextMode) => {
                          setAddMode(nextMode);
                          setValidationError(null);
                        },
                      })
                    }
                    onClick={() => {
                      setAddMode(tab.id);
                      setValidationError(null);
                    }}
                  >
                    {tab.icon}
                    {tab.label}
                  </button>
                ))}
              </div>
            ) : null}
            {showAgentForm ? (
              <form id={askAgentFormId} className="space-y-4" onSubmit={submitAskAgent}>
                <div className="space-y-1.5">
                  <Label htmlFor="action-agent-prompt">What should the action do?</Label>
                  <Textarea
                    id="action-agent-prompt"
                    placeholder="Make it so I can launch the docs site"
                    value={agentPrompt}
                    onChange={(event) => setAgentPrompt(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                        event.preventDefault();
                        event.currentTarget.form?.requestSubmit();
                      }
                    }}
                  />
                  <p className="text-xs text-muted-foreground">
                    The agent looks at the project, picks the command, and saves the action. You can
                    also type <code>/action</code> in the composer.
                  </p>
                </div>
                {agentChats.length > 1 ? (
                  <div className="space-y-1.5">
                    <Label>Chat</Label>
                    <Select
                      value={selectedAgentThreadId}
                      onValueChange={(value) => {
                        if (value) setAgentThreadId(value);
                      }}
                    >
                      <SelectTrigger className="w-full" aria-label="Chat to ask">
                        <SelectValue>
                          {agentChats.find((chat) => chat.threadId === selectedAgentThreadId)
                            ?.title ?? "This chat"}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup alignItemWithTrigger={false}>
                        {agentChats.map((chat) => (
                          <SelectItem key={chat.threadId} value={chat.threadId}>
                            {chat.title}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                ) : null}
                {validationError && <p className="text-sm text-destructive">{validationError}</p>}
              </form>
            ) : (
              <form id={addScriptFormId} className="space-y-4" onSubmit={submitAddScript}>
                <div className="space-y-1.5">
                  <Label htmlFor="script-name">Name</Label>
                  <div className="flex items-center gap-2">
                    <Popover onOpenChange={setIconPickerOpen} open={iconPickerOpen}>
                      <PopoverTrigger
                        render={
                          <Button
                            type="button"
                            variant="outline"
                            className="size-9 shrink-0 hover:bg-popover active:bg-popover data-pressed:bg-popover data-pressed:shadow-xs/5 data-pressed:before:shadow-[0_1px_--theme(--color-black/4%)] dark:border-transparent dark:bg-white/[0.035] dark:data-pressed:before:shadow-none"
                            aria-label="Choose icon"
                          />
                        }
                      >
                        <ScriptIcon icon={icon} className="size-4.5" />
                      </PopoverTrigger>
                      <PopoverPopup align="start">
                        <div className="grid grid-cols-3 gap-2">
                          {SCRIPT_ICONS.map((entry) => {
                            const isSelected = entry.id === icon;
                            return (
                              <button
                                key={entry.id}
                                type="button"
                                className={`relative flex flex-col items-center gap-2 rounded-md border px-2 py-2 text-xs dark:border-transparent ${
                                  isSelected
                                    ? "border-primary/70 bg-primary/10 dark:ring-1 dark:ring-primary/30"
                                    : "border-border/70 hover:bg-accent/60 dark:bg-white/[0.035]"
                                }`}
                                onClick={() => {
                                  setIcon(entry.id);
                                  setIconPickerOpen(false);
                                }}
                              >
                                <ScriptIcon icon={entry.id} className="size-4" />
                                <span>{entry.label}</span>
                              </button>
                            );
                          })}
                        </div>
                      </PopoverPopup>
                    </Popover>
                    <Input
                      id="script-name"
                      placeholder="Test"
                      value={name}
                      onChange={(event) => setName(event.target.value)}
                    />
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="script-keybinding">Keybinding</Label>
                  <Input
                    id="script-keybinding"
                    placeholder="Press shortcut"
                    value={keybinding}
                    readOnly
                    onKeyDown={captureKeybinding}
                  />
                  <p className="text-xs text-muted-foreground">
                    Press a shortcut. Use <code>Backspace</code> to clear.
                  </p>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="script-command">Command</Label>
                  <Textarea
                    id="script-command"
                    placeholder="bun test"
                    value={command}
                    onChange={(event) => setCommand(event.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="script-preview-url">Preview URL (optional)</Label>
                  <Input
                    id="script-preview-url"
                    placeholder="http://localhost:5173"
                    value={previewUrl}
                    onChange={(event) => setPreviewUrl(event.target.value)}
                  />
                  <p className="text-xs text-muted-foreground">
                    Open this URL in the in-app preview when this action runs.
                  </p>
                </div>
                <label className="flex items-center justify-between gap-3 rounded-md border border-border/70 px-3 py-2 text-sm dark:border-transparent dark:bg-white/[0.035]">
                  <span>Run automatically on worktree creation</span>
                  <Switch
                    checked={runOnWorktreeCreate}
                    onCheckedChange={(checked) => setRunOnWorktreeCreate(Boolean(checked))}
                  />
                </label>
                <label className="flex items-center justify-between gap-3 rounded-md border border-border/70 px-3 py-2 text-sm dark:border-transparent dark:bg-white/[0.035]">
                  <span className="flex flex-col gap-0.5">
                    <span>Check before finishing</span>
                    <span className="text-xs text-muted-foreground">
                      The agent runs this after editing files and keeps working until it passes.
                    </span>
                  </span>
                  <Switch
                    checked={checkBeforeDone}
                    onCheckedChange={(checked) => setCheckBeforeDone(Boolean(checked))}
                    aria-label="Check before finishing"
                  />
                </label>
                <label
                  className={`flex items-center justify-between gap-3 rounded-md border border-border/70 px-3 py-2 text-sm dark:border-transparent dark:bg-white/[0.035] ${
                    previewUrl.trim().length === 0 ? "opacity-60" : ""
                  }`}
                >
                  <span>Open preview automatically when this action runs</span>
                  <Switch
                    checked={autoOpenPreview}
                    disabled={previewUrl.trim().length === 0}
                    onCheckedChange={(checked) => setAutoOpenPreview(Boolean(checked))}
                  />
                </label>
                {validationError && <p className="text-sm text-destructive">{validationError}</p>}
              </form>
            )}
          </DialogPanel>
          <DialogFooter className="dark:border-transparent dark:bg-transparent">
            {isEditing && (
              <Button
                type="button"
                variant="destructive-outline"
                className="mr-auto"
                onClick={() => setDeleteConfirmOpen(true)}
              >
                Delete
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setDialogOpen(false);
              }}
            >
              Cancel
            </Button>
            {showAgentForm ? (
              <Button form={askAgentFormId} type="submit" disabled={askingAgent}>
                <SparklesIcon className="size-4" />
                Ask agent
              </Button>
            ) : (
              <Button form={addScriptFormId} type="submit">
                {isEditing ? "Save changes" : "Save action"}
              </Button>
            )}
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <AlertDialog open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete action "{name}"?</AlertDialogTitle>
            <AlertDialogDescription>This action cannot be undone.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
            <Button variant="destructive" onClick={confirmDeleteScript}>
              Delete action
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
