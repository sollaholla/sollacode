import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  describeProjectStorageCleanup,
  PROJECT_STORAGE_CLEANUP_LABEL,
  STORAGE_CLEANUP_DESCRIPTION,
} from "@t3tools/client-runtime/operations/storage-cleanup";
import { storageCleanupThreads } from "@t3tools/client-runtime/state/project-statistics";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  CommandId,
  EnvironmentId,
  HostVitals,
  ProjectId,
  ThreadId,
  StorageCleanupStartInput,
  StorageCleanupAskChatsResult,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import { HardDriveIcon, LoaderCircleIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { cn, newCommandId, newMessageId, newThreadId } from "~/lib/utils";
import { useProject, useProjects, useThreadShell, useThreadShells } from "~/state/entities";
import { useEnvironment } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { ToolbarControl } from "../ui/toolbar-control";
import {
  Popover,
  PopoverDescription,
  PopoverPopup,
  PopoverTitle,
  PopoverTrigger,
} from "../ui/popover";
import { describeStorage, formatStorageBytes } from "./HostVitalsChip.logic";

type CleanupRequest = {
  readonly environmentId: EnvironmentId;
  readonly input: StorageCleanupStartInput;
};

type CleanupDestination = {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
};

export function StorageCleanupPopover({
  environmentId,
  storage,
  className,
  compact = false,
  hostLabel: triggerHostLabel,
  popoverAlign = "end",
}: {
  readonly environmentId: EnvironmentId;
  readonly storage: NonNullable<HostVitals["storage"]>;
  readonly className?: string;
  readonly compact?: boolean | undefined;
  readonly hostLabel?: string | undefined;
  readonly popoverAlign?: "start" | "center" | "end" | undefined;
}) {
  const [open, setOpen] = useState(false);
  const request = useRef<CleanupRequest | null>(null);
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [created, setCreated] = useState<CleanupDestination | null>(null);
  const [navigationFailed, setNavigationFailed] = useState(false);
  const navigationInFlight = useRef(false);
  const project = useProject(
    created ? scopeProjectRef(created.environmentId, created.projectId) : null,
  );
  const thread = useThreadShell(
    created ? scopeThreadRef(created.environmentId, created.threadId) : null,
  );
  const destination = created && project && thread ? created : null;
  const environment = useEnvironment(environmentId);
  const connected = environment?.connection.phase === "connected";
  const supported = environment?.serverConfig?.storageCleanupThreads === true;
  const start = useAtomCommand(serverEnvironment.startStorageCleanup, { reportFailure: false });
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  const askChats = useAtomCommand(serverEnvironment.askChatsToCleanStorage, {
    reportFailure: false,
  });
  const bulkCommand = useRef<{
    readonly environmentId: EnvironmentId;
    readonly commandId: CommandId;
  } | null>(null);
  const bulkInFlight = useRef(false);
  const [askingChats, setAskingChats] = useState(false);
  const [chatReceipt, setChatReceipt] = useState<StorageCleanupAskChatsResult | null>(null);
  const [chatError, setChatError] = useState(false);
  const canAskChats = connected && environment?.serverConfig?.storageCleanupAskChats === true;
  const hostLabel = environment?.label
    ? redactSensitiveTextInline(environment.label)
    : "this machine";
  const bulkStatus = askingChats
    ? "Asking chats…"
    : chatError || chatReceipt?.failed
      ? "Review cleanup"
      : chatReceipt && chatReceipt.requested > 0
        ? `${chatReceipt.requested} asked`
        : chatReceipt
          ? "No chats asked"
          : null;

  useEffect(() => {
    if (bulkCommand.current && bulkCommand.current.environmentId !== environmentId) {
      bulkCommand.current = null;
    }
    if (request.current && request.current.environmentId !== environmentId) {
      request.current = null;
    }
    setChatReceipt(null);
    setChatError(false);
  }, [environmentId]);

  const askProjectChats = async () => {
    if (!canAskChats || bulkInFlight.current || inFlight.current) return;
    bulkInFlight.current = true;
    const targetEnvironmentId = environmentId;
    if (bulkCommand.current?.environmentId !== targetEnvironmentId) {
      bulkCommand.current = { environmentId: targetEnvironmentId, commandId: newCommandId() };
    }
    const { commandId } = bulkCommand.current;
    setOpen(false);
    setAskingChats(true);
    setChatError(false);
    setChatReceipt(null);
    try {
      const result = await askChats({
        environmentId: targetEnvironmentId,
        input: { commandId },
      });
      if (result._tag !== "Success") {
        setChatError(true);
        return;
      }
      setChatReceipt(result.value);
      if (result.value.failed === 0 && bulkCommand.current?.environmentId === targetEnvironmentId) {
        bulkCommand.current = null;
      }
    } finally {
      bulkInFlight.current = false;
      setAskingChats(false);
    }
  };

  const create = async () => {
    if (inFlight.current || bulkInFlight.current || !connected || !supported) return;
    if (created) {
      setError(null);
      setNavigationFailed(false);
      return;
    }
    inFlight.current = true;
    setPending(true);
    setError(null);
    request.current ??= {
      environmentId,
      input: { threadId: newThreadId(), messageId: newMessageId(), commandId: newCommandId() },
    };
    try {
      const result = await start(request.current);
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        throw squashAtomCommandFailure(result);
      }
      setCreated({ environmentId: request.current.environmentId, ...result.value });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to create the cleanup thread.");
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };

  // The RPC receipt can beat the shell stream. Navigating before both records
  // arrive makes the thread route redirect to the unrelated new-draft landing.
  // Keep this watcher outside the popup so dismissing it cannot lose the handoff.
  useEffect(() => {
    if (!destination || navigationFailed || navigationInFlight.current) return;
    navigationInFlight.current = true;
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: destination.environmentId, threadId: destination.threadId },
    })
      .then(() => {
        setOpen(false);
        setCreated(null);
        request.current = null;
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : "Unable to open the cleanup thread.");
        setNavigationFailed(true);
      })
      .finally(() => {
        navigationInFlight.current = false;
      });
  }, [destination, navigate, navigationFailed]);

  const safeTriggerHostLabel = triggerHostLabel
    ? redactSensitiveTextInline(triggerHostLabel)
    : undefined;
  const triggerAriaLabel = `${safeTriggerHostLabel ? `${safeTriggerHostLabel}: ` : ""}Storage: ${describeStorage(storage)}. ${bulkStatus ?? "Free up storage space"}`;
  const iconClassName = compact ? "size-3 md:size-3.5" : "size-3.5";
  const triggerContent = (
    <>
      {askingChats ? (
        <LoaderCircleIcon
          className={cn(iconClassName, "animate-spin motion-reduce:animate-none")}
          aria-hidden
        />
      ) : (
        <HardDriveIcon className={iconClassName} aria-hidden />
      )}
      {safeTriggerHostLabel ? (
        <>
          <span className="max-w-14 truncate text-muted-foreground sm:max-w-24">
            {safeTriggerHostLabel}
          </span>
          <span aria-hidden="true" className="text-muted-foreground/50">
            ·
          </span>
        </>
      ) : null}
      <span className="whitespace-nowrap">{formatStorageBytes(storage.freeBytes)}</span>
      {bulkStatus ? (
        <span role="status" className="rounded-full bg-surface-hover px-1.5 text-foreground">
          {bulkStatus}
        </span>
      ) : null}
    </>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label={triggerAriaLabel}
        // Outlined like the header controls beside it. Compact mode keeps the
        // layout box aligned with neighboring mobile header controls while
        // relying on Button's non-bloating coarse-pointer hit area.
        render={
          <ToolbarControl
            className={cn(
              compact
                ? "group/storage-trigger border-[var(--line)] hover:border-foreground/40 max-md:h-6.5 max-md:min-h-6.5 max-md:min-w-0 max-md:gap-1 max-md:rounded-md max-md:px-1.5 max-md:text-caption max-sm:h-6.5 max-sm:min-h-6.5 max-sm:min-w-0 max-sm:px-1.5 sm:max-md:h-6.5 sm:max-md:min-h-6.5 sm:max-md:min-w-0 sm:max-md:px-1.5 sm:max-md:text-caption pointer-coarse:max-md:min-h-6.5 pointer-coarse:max-md:min-w-0"
                : "group/storage-trigger border-[var(--line)] max-sm:h-11 max-sm:border-0 max-sm:bg-transparent max-sm:px-0",
              className,
            )}
          />
        }
      >
        {compact ? (
          triggerContent
        ) : (
          <span className="inline-flex h-7 items-center gap-1.5 rounded-[10px] border border-[var(--line)] px-2.5 transition-colors group-hover/storage-trigger:border-foreground/40 sm:contents">
            {triggerContent}
          </span>
        )}
      </PopoverTrigger>
      <PopoverPopup side="bottom" align={popoverAlign} className="w-80 max-w-[calc(100vw-2rem)]">
        <PopoverTitle className="text-sm">Free up storage space</PopoverTitle>
        <p className="mt-1 text-xs tabular-nums text-muted-foreground">
          {describeStorage(storage)}
        </p>
        <PopoverDescription className="mt-3 text-sm">
          {STORAGE_CLEANUP_DESCRIPTION}
        </PopoverDescription>
        <div className="mt-3 space-y-3">
          <p className="text-xs text-muted-foreground">
            {!connected
              ? "Connect to this machine to start cleanup."
              : !supported
                ? "Update Solla Code on this machine to start a dedicated cleanup thread."
                : `Dedicated workspace on ${hostLabel}`}
          </p>
          {created && !navigationFailed ? (
            <p role="status" className="text-xs text-muted-foreground">
              {connected
                ? "Your cleanup thread was created. Opening it…"
                : "Your cleanup thread was created. Waiting to reconnect…"}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}
          <Button
            className="w-full"
            disabled={
              pending ||
              askingChats ||
              (created !== null && !navigationFailed) ||
              !connected ||
              !supported
            }
            onClick={() => void create()}
          >
            {pending
              ? "Creating thread…"
              : created
                ? navigationFailed
                  ? "Open cleanup thread"
                  : "Opening thread…"
                : "Create cleanup thread"}
          </Button>
          {environment?.serverConfig?.storageCleanupAskChats === true ? (
            <div className="space-y-2 border-t border-border pt-3">
              <p className="text-xs text-muted-foreground">
                Asks active project chats on {hostLabel}. Each chat uses its current settings.
                Cleanup waits for active work to finish.
              </p>
              {chatReceipt ? (
                <p role="status" className="text-xs text-muted-foreground">
                  {describeProjectStorageCleanup(chatReceipt)}
                </p>
              ) : null}
              {chatError ? (
                <p role="alert" className="text-xs text-destructive">
                  The host didn’t confirm the requests. Retry to check delivery.
                </p>
              ) : null}
              <Button
                className="w-full"
                variant="outline"
                disabled={!canAskChats || askingChats || pending}
                onClick={() => void askProjectChats()}
              >
                {askingChats
                  ? "Asking chats…"
                  : chatError || chatReceipt?.failed
                    ? "Retry cleanup requests"
                    : PROJECT_STORAGE_CLEANUP_LABEL}
              </Button>
            </div>
          ) : null}
          {created ? null : (
            <LastCleanupButton
              environmentId={environmentId}
              onOpen={(threadId) => {
                setOpen(false);
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: { environmentId, threadId },
                });
              }}
            />
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

/**
 * Storage cleanup is not a project in the sidebar, so its last chat is reached
 * from here. Mounted only while the popup is open: it reads every project and
 * chat, and the chip itself must not re-render on each chat update.
 */
function LastCleanupButton({
  environmentId,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly onOpen: (threadId: ThreadId) => void;
}) {
  const projects = useProjects();
  const threads = useThreadShells();
  const lastCleanup = useMemo(
    () => storageCleanupThreads(threads, projects, environmentId)[0] ?? null,
    [environmentId, projects, threads],
  );
  if (!lastCleanup) return null;
  return (
    <Button className="w-full" variant="outline" onClick={() => onOpen(lastCleanup.id)}>
      Open last cleanup thread
    </Button>
  );
}
