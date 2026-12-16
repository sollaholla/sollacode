import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isProviderSharedBackendSupported,
  isSharedBackendChatMode,
  isSharedBackendPoolThread,
  resolveSharedBackendModelSelection,
} from "@t3tools/client-runtime/state/shared-backend-selectors";
import { selectModelWithHighEffort } from "@t3tools/client-runtime/state/model-selection";
import { isThreadUsageLocked } from "@t3tools/client-runtime/state/thread-activity";
import {
  applyThreadAssignments,
  assignableProvider,
  assignEffort,
  assignProvider,
  buildBulkThreadAssignments,
  changeBulkAssignment,
  type BulkAssignmentDraft,
  type BulkAssignmentField,
  describeThreadAssignmentOutcome,
  effortForSelection,
  formatAssignmentAccountName,
  formatAssignmentProviderName,
  isAssignableThread,
  pausedOnAnotherInstance,
  providerAllowedForThread,
  runsOnAnotherInstance,
} from "@t3tools/client-runtime/state/thread-provider-assignments";
import {
  MessageId,
  ProviderDriverKind,
  type ModelSelection,
  type ServerProvider,
} from "@t3tools/contracts";
import { RESUME_PROMPT } from "@t3tools/shared/resumePrompt";
import { Link } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import {
  ArrowDownIcon,
  ArrowUpDownIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  LayersIcon,
} from "lucide-react";
import {
  type ReactNode,
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { cn, newMessageId } from "../../lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useThreadShells } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { environmentServerConfigsAtom } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { vmAgentEnvironment } from "../../state/vmAgents";
import { ExternalProviderIcon } from "../Icons";
import { resolveSidebarV2Status } from "../Sidebar.logic";
import { PROVIDER_ICON_BY_PROVIDER } from "../chat/providerIconUtils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { SettingsSection } from "./settingsLayout";
import { useLatestRef } from "~/hooks/useLatestRef";

const PAGE_SIZE = 25;
const LOAD_MORE_DISTANCE_PX = 240;
const TABLE_COLUMNS = [
  { id: "chat", label: "Chat", width: "" },
  { id: "status", label: "Status", width: "w-26" },
  { id: "provider", label: "Provider", width: "w-30" },
  { id: "account", label: "Account", width: "w-36" },
  { id: "model", label: "Model", width: "w-[20%]" },
  { id: "effort", label: "Effort", width: "w-28" },
] as const;
type AssignmentColumn = (typeof TABLE_COLUMNS)[number]["id"];
const assignmentCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const STATUS_LABELS = {
  approval: "Needs approval",
  input: "Needs input",
  working: "Working",
  failed: "Failed",
  ready: "Ready",
  paused: "Usage paused",
};
const STATUS_COLORS = {
  approval: "bg-amber-500",
  input: "bg-amber-500",
  working: "bg-emerald-500",
  failed: "bg-red-500",
  ready: "bg-muted-foreground/50",
  paused: "bg-amber-500",
};

function ExplainerTooltip({ text }: { text: string }) {
  return (
    <TooltipPopup
      role="tooltip"
      align="start"
      sideOffset={6}
      className="max-w-[min(26rem,calc(100vw-1.5rem))]"
    >
      <span className="block whitespace-normal [overflow-wrap:anywhere] text-left leading-relaxed">
        {text}
      </span>
    </TooltipPopup>
  );
}

function AssignmentSelect({
  label,
  value,
  selectedLabel,
  providerDriver,
  onValueChange,
  disabled,
  children,
}: {
  label: string;
  value: string;
  selectedLabel: string;
  providerDriver?: string | undefined;
  onValueChange: (value: string) => void;
  disabled: boolean;
  children: ReactNode;
}) {
  const textRef = useRef<HTMLSpanElement>(null);
  const [showTooltip, setShowTooltip] = useState(false);
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (next !== null) onValueChange(next);
      }}
    >
      <Tooltip
        open={showTooltip}
        onOpenChange={(open) => {
          const text = textRef.current;
          setShowTooltip(open && text !== null && text.scrollWidth > text.clientWidth);
        }}
      >
        <TooltipTrigger
          render={
            <SelectTrigger
              size="sm"
              className="min-w-0 max-md:min-h-11 pointer-coarse:min-h-11 text-xs"
              aria-label={`${label}: ${selectedLabel}`}
            />
          }
        >
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <AssignmentProviderIcon driver={providerDriver} />
            <span ref={textRef} className="min-w-0 truncate">
              {selectedLabel}
            </span>
          </span>
        </TooltipTrigger>
        <ExplainerTooltip text={selectedLabel} />
      </Tooltip>
      <SelectPopup
        alignItemWithTrigger={false}
        popupClassName="max-w-[min(26rem,calc(100vw-1.5rem))] [&_[data-slot=select-item-text]]:whitespace-normal [&_[data-slot=select-item-text]]:[overflow-wrap:anywhere]"
      >
        {children}
      </SelectPopup>
    </Select>
  );
}

function AssignmentProviderIcon({ driver }: { driver: string | undefined }) {
  if (!driver) return null;
  const Icon = PROVIDER_ICON_BY_PROVIDER[ProviderDriverKind.make(driver)] ?? ExternalProviderIcon;
  return <Icon aria-hidden="true" className="size-3.5 shrink-0" />;
}

function AssignmentOptionLabel({ driver, label }: { driver?: string | undefined; label: string }) {
  if (!driver) return label;
  return (
    <span className="flex items-center gap-2">
      <AssignmentProviderIcon driver={driver} />
      <span className="min-w-0">{label}</span>
    </span>
  );
}

const providerName = formatAssignmentProviderName;
const accountName = formatAssignmentAccountName;

function AssignmentChatTitle({ title, row }: { title: string; row: EnvironmentThreadShell }) {
  const labelRef = useRef<HTMLSpanElement>(null);
  const [showTooltip, setShowTooltip] = useState(false);
  return (
    <Popover
      onOpenChange={(open) => {
        if (open) setShowTooltip(false);
      }}
    >
      <Tooltip
        open={showTooltip}
        onOpenChange={(open) => {
          const label = labelRef.current;
          setShowTooltip(open && label !== null && label.scrollWidth > label.clientWidth);
        }}
      >
        <TooltipTrigger
          render={
            <PopoverTrigger className="flex min-h-6 max-md:min-h-11 pointer-coarse:min-h-11 w-full min-w-0 items-center gap-1.5 rounded-sm text-left font-medium hover:text-primary focus-visible:outline-2 focus-visible:outline-ring" />
          }
        >
          <span ref={labelRef} className="min-w-0 truncate">
            {title}
          </span>
          <ChevronDownIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
        </TooltipTrigger>
        <ExplainerTooltip text={title} />
      </Tooltip>
      <PopoverPopup align="start" className="w-72">
        <p className="mb-2 [overflow-wrap:anywhere] text-sm font-medium">{title}</p>
        <Link
          className="inline-flex min-h-6 max-md:min-h-11 pointer-coarse:min-h-11 items-center text-xs text-primary hover:underline"
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(scopeThreadRef(row.environmentId, row.id))}
        >
          Open chat
        </Link>
      </PopoverPopup>
    </Popover>
  );
}

const EMPTY_AGENTS_RESULT_ATOM = Atom.make(AsyncResult.initial<never, never>(false));

export function ThreadProviderAssignments() {
  const threads = useThreadShells();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const [environment, setEnvironment] = useState<EnvironmentThreadShell["environmentId"] | null>(
    null,
  );
  const primaryEnvironment = usePrimaryEnvironmentId();
  const environmentId =
    environment && configs.has(environment)
      ? environment
      : primaryEnvironment && configs.has(primaryEnvironment)
        ? primaryEnvironment
        : configs.keys().next().value;
  const config = environmentId ? configs.get(environmentId) : null;
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<{ column: AssignmentColumn; descending: boolean } | null>(null);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [showBottomFade, setShowBottomFade] = useState(false);
  const scrollRegion = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [feedback, setFeedback] = useState("");
  const [resumingEnvironmentId, setResumingEnvironmentId] = useState<
    EnvironmentThreadShell["environmentId"] | null
  >(null);
  const [stoppingResume, setStoppingResume] = useState(false);
  const [bulk, setBulk] = useState<BulkAssignmentDraft>({});
  const update = useAtomCommand(threadEnvironment.updateMetadata, { reportFailure: false });
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const resumePausedThreads = useAtomCommand(orchestrationEnvironment.resumePausedThreads, {
    reportFailure: false,
  });
  const stopResumingThreads = useAtomCommand(orchestrationEnvironment.stopResumingThreads, {
    reportFailure: false,
  });

  const agentsAtom = useMemo(
    () => (environmentId ? vmAgentEnvironment.agents({ environmentId, input: {} }) : null),
    [environmentId],
  );
  const agentsResult = useAtomValue(agentsAtom ?? EMPTY_AGENTS_RESULT_ATOM);
  const liveAgentThreadIds = useMemo<ReadonlySet<string> | null>(() => {
    if (!agentsAtom || !AsyncResult.isAsyncResult(agentsResult)) return null;
    const latest = Option.getOrNull(AsyncResult.value(agentsResult));
    if (latest?.type !== "snapshot") return null;
    return new Set(latest.agents.map((agent) => String(agent.threadId)));
  }, [agentsAtom, agentsResult]);

  const rowById = useMemo(
    () =>
      new Map(
        threads
          .filter((row) => row.environmentId === environmentId)
          .map((row) => [String(row.id), row]),
      ),
    [threads, environmentId],
  );
  const rows = useMemo(
    () =>
      threads
        .filter(
          (thread) =>
            thread.environmentId === environmentId &&
            isAssignableThread(thread, {
              getThread: (id) => rowById.get(id),
              liveAgentThreadIds,
            }),
        )
        .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)),
    [threads, environmentId, rowById, liveAgentThreadIds],
  );
  // Apply walks its chats one at a time; each step reads the chat as it is by
  // then, which this render's map cannot tell it.
  const latestRowById = useLatestRef(rowById);
  const filtered = rows.filter((row) =>
    row.title.toLowerCase().includes(search.trim().toLowerCase()),
  );
  const selectedRows = rows.filter((row) => selected.has(row.id));
  const providers = config?.providers ?? [];
  const providerById = new Map(providers.map((provider) => [provider.instanceId, provider]));
  const readyProviders = providers.filter(assignableProvider);
  const policyByThread = config?.settings.threadModelPolicies;
  const isSharedBackendMode = isSharedBackendChatMode(config?.settings);
  const sharedAssignmentOptions = useMemo(
    () => (config?.settings ? { settings: config.settings, providers } : undefined),
    [config?.settings, providers],
  );
  const availableTo = (thread: EnvironmentThreadShell, provider: ServerProvider) =>
    providerAllowedForThread(thread, provider, policyByThread, (id) => rowById.get(id));

  function assignmentLabels(row: EnvironmentThreadShell) {
    const rawSelection = row.modelSelection;
    const current = providerById.get(rawSelection.instanceId);
    // Side chats, agents and chats outside the provider's pooled access modes
    // keep their own model; assignments decide per target provider.
    const assignmentOptions = sharedAssignmentOptions
      ? { ...sharedAssignmentOptions, thread: row }
      : undefined;
    const sharedLocked = Boolean(
      isSharedBackendMode &&
      current &&
      isProviderSharedBackendSupported(current) &&
      isSharedBackendPoolThread(row, current),
    );
    const selection =
      sharedLocked && current
        ? (resolveSharedBackendModelSelection(config?.settings, providers, current.instanceId) ??
          rawSelection)
        : rawSelection;
    const accounts = providers.filter((provider) => provider.driver === current?.driver);
    const effort = effortForSelection(selection, current);
    const currentEffort = selection.options?.find((option) => option.id === effort?.id)?.value;
    const effortValue =
      typeof currentEffort === "string"
        ? currentEffort
        : (effort?.currentValue ??
          effort?.options.find((option) => option.isDefault)?.id ??
          effort?.options[0]?.id ??
          "");
    const status = isThreadUsageLocked(row) ? "paused" : resolveSidebarV2Status(row);
    return {
      current,
      sharedLocked,
      assignmentOptions,
      accounts,
      effort,
      effortValue,
      status,
      labels: {
        chat: notificationDisplayText(row.title),
        status: STATUS_LABELS[status],
        provider: current ? providerName(current.driver) : "Unavailable",
        account: current ? accountName(current, accounts) : "Unavailable",
        model: notificationDisplayText(
          current?.models.find((model) => model.slug === selection.model)?.name ?? selection.model,
        ),
        effort: effort?.options.find((option) => option.id === effortValue)?.label ?? effortValue,
      },
    };
  }

  const sorted = sort
    ? filtered
        .map((row) => ({ row, label: assignmentLabels(row).labels[sort.column] }))
        .sort(
          (left, right) =>
            (sort.descending ? -1 : 1) * assignmentCollator.compare(left.label, right.label),
        )
        .map(({ row }) => row)
    : filtered;
  const visible = sorted.slice(0, limit);
  const totalCount = sorted.length;
  const visibleCount = visible.length;
  const updateScrollState = useCallback(() => {
    const region = scrollRegion.current;
    if (!region || region.clientHeight === 0) return;
    const distanceToEnd = region.scrollHeight - region.clientHeight - region.scrollTop;
    const hasMore = visibleCount < totalCount;
    setShowBottomFade(hasMore || distanceToEnd > 1);
    if (hasMore && distanceToEnd <= LOAD_MORE_DISTANCE_PX) {
      startTransition(() => {
        setLimit((current) => Math.max(current, visibleCount + PAGE_SIZE));
      });
    }
  }, [totalCount, visibleCount]);

  useEffect(() => {
    const region = scrollRegion.current;
    if (!region) return;
    updateScrollState();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateScrollState);
    observer.observe(region);
    const table = region.querySelector("table");
    if (table) observer.observe(table);
    return () => observer.disconnect();
  }, [updateScrollState]);

  function resetScroll() {
    if (scrollRegion.current) scrollRegion.current.scrollTop = 0;
    setLimit(PAGE_SIZE);
  }

  const matchingSelected = filtered.filter((row) => selected.has(row.id)).length;
  const allMatchingSelected = filtered.length > 0 && matchingSelected === filtered.length;
  function toggle(ids: ReadonlyArray<string>, checked: boolean) {
    setSelected((previous) => {
      const next = new Set(previous);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  async function save(
    changes: ReadonlyArray<{ row: EnvironmentThreadShell; selection: ModelSelection }>,
    unchanged = 0,
  ) {
    const changed = changes.filter(
      ({ row, selection }) =>
        selection !== row.modelSelection ||
        runsOnAnotherInstance(row, selection) ||
        pausedOnAnotherInstance(row, selection),
    );
    if (savingRef.current || changed.length === 0) return;
    savingRef.current = true;
    setSaving(true);
    setFeedback("");
    setResumingEnvironmentId(null);
    try {
      const outcome = await applyThreadAssignments(changed, {
        save: async (row, selection) =>
          (
            await update({
              environmentId: row.environmentId,
              input: { threadId: row.id, modelSelection: selection },
            })
          )._tag === "Success",
        switchRunningTurn: async (row, request) =>
          (
            await startTurn({
              environmentId: row.environmentId,
              input: {
                threadId: row.id,
                message: {
                  messageId: request.messageId,
                  role: "user",
                  text: request.text,
                  attachments: [],
                },
                modelSelection: request.modelSelection,
                runtimeMode: request.runtimeMode,
                interactionMode: request.interactionMode,
                expectedActiveTurnId: request.expectedActiveTurnId,
              },
            })
          )._tag === "Success",
        resumePaused: async (pausedRows) => {
          if (pausedRows.length === 0) return 0;
          const targetEnvironmentId = pausedRows[0]!.row.environmentId;
          if (config?.environment.capabilities.pausedThreadBulkResume === true) {
            const result = await resumePausedThreads({
              environmentId: targetEnvironmentId,
              input: {
                threadIds: pausedRows.slice(0, 200).map(({ row }) => row.id),
              },
            });
            if (result._tag !== "Success") return 0;
            if (result.value.queued > 0) setResumingEnvironmentId(targetEnvironmentId);
            return result.value.queued;
          }
          let resumed = 0;
          for (const { row, selection } of pausedRows) {
            const result = await startTurn({
              environmentId: row.environmentId,
              input: {
                threadId: row.id,
                message: {
                  messageId: MessageId.make(newMessageId()),
                  role: "user",
                  text: RESUME_PROMPT,
                  attachments: [],
                },
                modelSelection: selection,
                runtimeMode: row.runtimeMode,
                interactionMode: row.interactionMode,
              },
            });
            if (result._tag === "Success") resumed += 1;
          }
          return resumed;
        },
        latest: (row) => latestRowById.current.get(String(row.id)),
        newId: newMessageId,
        serverGuardsRunningTurn: config?.environment.capabilities.turnStartActiveTurnGuard === true,
      });
      setFeedback(describeThreadAssignmentOutcome(outcome, unchanged));
    } finally {
      savingRef.current = false;
      setSaving(false);
      setBulk({});
    }
  }

  async function stopResuming() {
    if (!resumingEnvironmentId || stoppingResume) return;
    setStoppingResume(true);
    try {
      const result = await stopResumingThreads({
        environmentId: resumingEnvironmentId,
        input: {},
      });
      setResumingEnvironmentId(null);
      setFeedback(
        result._tag === "Failure"
          ? "Could not stop resuming remaining chats."
          : result.value.stopped
            ? "Stopped resuming remaining chats."
            : "Every chat had already resumed.",
      );
    } finally {
      setStoppingResume(false);
    }
  }

  const bulkPlan = buildBulkThreadAssignments(
    selectedRows,
    providers,
    availableTo,
    bulk,
    config?.settings ? { settings: config.settings } : undefined,
  );
  const bulkFields: ReadonlyArray<{
    field: BulkAssignmentField;
    label: string;
    keep: string;
    options: ReadonlyArray<{ id: string; label: string; driver?: string }>;
  }> = [
    {
      field: "provider",
      label: "Provider",
      keep: bulk.account ? "Selected account’s provider" : "Current provider",
      options: bulkPlan.providers.map((driver) => ({
        id: driver,
        label: providerName(driver),
        driver,
      })),
    },
    {
      field: "account",
      label: "Account",
      keep: bulk.provider ? "Automatic account" : "Current account",
      options: bulkPlan.accounts.map((account) => ({
        id: account.instanceId,
        label: `${providerName(account.driver)} · ${accountName(
          account,
          providers.filter((entry) => entry.driver === account.driver),
        )}`,
        driver: account.driver,
      })),
    },
    { field: "model", label: "Model", keep: "Automatic model", options: bulkPlan.models },
    { field: "effort", label: "Effort", keep: "Automatic effort", options: bulkPlan.efforts },
  ];
  return (
    <SettingsSection title="Chat assignments" id="setting-provider-chat-assignments">
      <p className="px-1 text-[13px] leading-relaxed text-muted-foreground">
        Choose the provider, account, model, and effort for each chat’s next turn.
      </p>
      {isSharedBackendMode ? (
        <div
          data-shared-backend-assignments-banner="true"
          className="mt-2 flex items-start gap-2 rounded-lg border border-primary/25 bg-primary/8 px-3 py-2 text-xs text-foreground/90"
        >
          <LayersIcon className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden="true" />
          <p className="leading-relaxed">
            <strong>Shared Backend mode is active.</strong> Main chats on supporting providers use
            one shared pool model and effort configured in Models settings. Side chats, agents, Vibe
            chats and the Orchestrator keep dedicated sessions and their own model.
          </p>
        </div>
      ) : null}
      <div className="my-3 flex flex-wrap items-center gap-2">
        {configs.size > 1 ? (
          <div className="w-40 min-w-0">
            <AssignmentSelect
              label="Environment"
              selectedLabel={notificationDisplayText(config?.environment.label ?? "Environment")}
              value={environmentId ?? ""}
              disabled={saving}
              onValueChange={(value) => {
                setEnvironment([...configs.keys()].find((id) => id === value) ?? null);
                setSelected(new Set());
                setBulk({});
                resetScroll();
                setFeedback("");
                setResumingEnvironmentId(null);
              }}
            >
              {[...configs].map(([id, value]) => (
                <SelectItem key={id} value={id}>
                  {notificationDisplayText(value.environment.label)}
                </SelectItem>
              ))}
            </AssignmentSelect>
          </div>
        ) : null}
        <Input
          className="w-40 text-base sm:text-xs [&_[data-slot=input]]:max-md:h-11 [&_[data-slot=input]]:max-md:leading-11 [&_[data-slot=input]]:pointer-coarse:h-11 [&_[data-slot=input]]:pointer-coarse:leading-11"
          size="sm"
          type="search"
          aria-label="Filter chats"
          placeholder="Filter chats"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            resetScroll();
          }}
        />
        {selectedRows.length > 0 ? (
          <>
            <span className="text-xs tabular-nums text-muted-foreground">
              {selectedRows.length} selected
            </span>
            {bulkFields.map(({ field, label, keep, options }) => {
              const value = bulk[field] ?? "";
              const choice = options.find((option) => option.id === value);
              return (
                <div key={field} className="w-38 min-w-0">
                  <AssignmentSelect
                    label={`Bulk ${label.toLowerCase()}`}
                    selectedLabel={choice?.label ?? (value ? "Unavailable" : keep)}
                    providerDriver={choice?.driver}
                    value={value}
                    disabled={saving || (options.length === 0 && !value)}
                    onValueChange={(next) =>
                      setBulk((draft) => changeBulkAssignment(draft, field, next))
                    }
                  >
                    <SelectItem value="">{keep}</SelectItem>
                    {options.map((option) => (
                      <SelectItem key={option.id} value={option.id}>
                        <AssignmentOptionLabel driver={option.driver} label={option.label} />
                      </SelectItem>
                    ))}
                  </AssignmentSelect>
                </div>
              );
            })}
            <Button
              size="sm"
              disabled={bulkPlan.changes.length === 0 || saving}
              onClick={() =>
                void save(bulkPlan.changes, selectedRows.length - bulkPlan.changes.length)
              }
            >
              Apply
              {bulkPlan.changes.length > 0 && bulkPlan.changes.length < selectedRows.length
                ? ` (${bulkPlan.changes.length} of ${selectedRows.length})`
                : ""}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={saving}
              onClick={() => {
                setSelected(new Set());
                setBulk({});
              }}
            >
              Clear
            </Button>
          </>
        ) : null}
      </div>
      {filtered.length === 0 ? (
        <p className="text-sm text-muted-foreground">No matching chats.</p>
      ) : (
        <Table
          className="min-w-[49rem] table-fixed text-left"
          containerProps={{
            role: "region",
            "aria-label": "Chat assignments table",
            tabIndex: 0,
            ref: scrollRegion,
            onScroll: updateScrollState,
            className: cn(
              "max-h-[min(28rem,55dvh)] overflow-auto rounded-xl border border-border bg-card focus-visible:outline-2 focus-visible:outline-ring",
              showBottomFade && "mask-b-from-[calc(100%-1.5rem)]",
            ),
          }}
        >
          <TableHeader className="sticky top-0 z-10 bg-card shadow-[0_1px_0_var(--border)]">
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col" className="w-10 pl-3 max-md:w-13 max-md:px-3.5 max-md:py-2.5">
                <Checkbox
                  aria-label="Select all matching chats"
                  checked={allMatchingSelected}
                  indeterminate={matchingSelected > 0 && !allMatchingSelected}
                  disabled={saving}
                  onCheckedChange={(checked) => {
                    toggle(
                      filtered.map((row) => row.id),
                      checked,
                    );
                    setBulk({});
                  }}
                />
              </TableHead>
              {TABLE_COLUMNS.map(({ id, label, width }) => {
                const active = sort?.column === id;
                const SortIcon = active
                  ? sort.descending
                    ? ArrowDownIcon
                    : ArrowUpIcon
                  : ArrowUpDownIcon;
                return (
                  <TableHead
                    key={id}
                    scope="col"
                    className={width}
                    aria-sort={active ? (sort.descending ? "descending" : "ascending") : undefined}
                  >
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className={cn(
                        "md:-ml-2 gap-1.5 px-2 max-md:min-h-11 pointer-coarse:min-h-11 text-xs",
                        !active && "text-muted-foreground",
                      )}
                      onClick={() => {
                        setSort(
                          active && sort.descending ? null : { column: id, descending: active },
                        );
                        resetScroll();
                      }}
                    >
                      {label}
                      <SortIcon aria-hidden="true" className="size-3" />
                    </Button>
                  </TableHead>
                );
              })}
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.map((row) => {
              const selection = row.modelSelection;
              const {
                current,
                sharedLocked,
                assignmentOptions,
                accounts,
                effort,
                effortValue,
                status,
                labels,
              } = assignmentLabels(row);
              const available = readyProviders
                .map((provider) => availableTo(row, provider))
                .filter((provider) => provider.models.length > 0);
              const currentModels = current ? availableTo(row, current).models : [];
              const saveRow = (next: ModelSelection) => void save([{ row, selection: next }]);
              return (
                <TableRow key={row.id} data-state={selected.has(row.id) ? "selected" : undefined}>
                  <TableCell className="pl-3 max-md:px-3.5 max-md:py-2.5">
                    <Checkbox
                      aria-label={`Select ${labels.chat}`}
                      disabled={saving}
                      checked={selected.has(row.id)}
                      onCheckedChange={(checked) => {
                        toggle([row.id], checked);
                        setBulk({});
                      }}
                    />
                  </TableCell>
                  <TableCell>
                    <AssignmentChatTitle title={labels.chat} row={row} />
                  </TableCell>
                  <TableCell>
                    <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                      <span
                        className={cn("size-1.5 shrink-0 rounded-full", STATUS_COLORS[status])}
                        aria-hidden="true"
                      />
                      <span className="truncate">{labels.status}</span>
                    </span>
                  </TableCell>
                  <TableCell>
                    <AssignmentSelect
                      label={`Provider for ${labels.chat}`}
                      selectedLabel={labels.provider}
                      providerDriver={current?.driver}
                      value={current?.driver ?? ""}
                      disabled={saving}
                      onValueChange={(value) => {
                        const target = available.find((provider) => provider.driver === value);
                        if (target) saveRow(assignProvider(selection, target, assignmentOptions));
                      }}
                    >
                      {[
                        ...new Set([
                          ...(current ? [current.driver] : []),
                          ...available.map((provider) => provider.driver),
                        ]),
                      ].map((driver) => (
                        <SelectItem key={driver} value={driver}>
                          <AssignmentOptionLabel driver={driver} label={providerName(driver)} />
                        </SelectItem>
                      ))}
                    </AssignmentSelect>
                  </TableCell>
                  <TableCell>
                    <div className="flex min-w-0 flex-col">
                      <AssignmentSelect
                        label={`Account for ${labels.chat}`}
                        selectedLabel={labels.account}
                        value={current?.instanceId ?? ""}
                        disabled={saving || !current}
                        onValueChange={(value) => {
                          const target = available.find(
                            (provider) => provider.instanceId === value,
                          );
                          if (target) saveRow(assignProvider(selection, target, assignmentOptions));
                        }}
                      >
                        {accounts
                          .filter(
                            (provider) =>
                              provider === current ||
                              available.some((item) => item.instanceId === provider.instanceId),
                          )
                          .map((provider) => (
                            <SelectItem key={provider.instanceId} value={provider.instanceId}>
                              {accountName(provider, accounts)}
                            </SelectItem>
                          ))}
                      </AssignmentSelect>
                      <RedactedSensitiveText
                        value={current?.auth.email ?? current?.auth.label}
                        ariaLabel="Reveal account identity"
                        revealTooltip="Reveal account identity"
                        hideTooltip="Hide account identity"
                        className="mt-0.5 max-w-full self-start"
                      />
                    </div>
                  </TableCell>
                  <TableCell>
                    {sharedLocked ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <div
                              data-shared-backend-locked-model={row.id}
                              // Focusable so keyboard users can reach the pool-control explanation.
                              tabIndex={0}
                              className="flex min-w-0 items-center gap-1.5 text-xs text-foreground/90 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            />
                          }
                        >
                          <span className="min-w-0 truncate font-medium">{labels.model}</span>
                          <Badge
                            variant="outline"
                            className="h-4 shrink-0 border-primary/30 bg-primary/10 px-1.5 py-0 text-[10px] font-medium leading-none text-primary"
                          >
                            Shared
                          </Badge>
                        </TooltipTrigger>
                        <ExplainerTooltip
                          text={`Pool-controlled in Shared Backend mode. Update ${labels.provider}’s shared model in Settings → Providers or the composer model picker.`}
                        />
                      </Tooltip>
                    ) : (
                      <AssignmentSelect
                        label={`Model for ${labels.chat}`}
                        selectedLabel={labels.model}
                        value={selection.model}
                        disabled={
                          saving ||
                          !current ||
                          !assignableProvider(current) ||
                          currentModels.length === 0
                        }
                        onValueChange={(value) => {
                          const model = currentModels.find((item) => item.slug === value);
                          if (model)
                            saveRow(
                              selectModelWithHighEffort(
                                selection,
                                { instanceId: selection.instanceId, model: model.slug },
                                model.capabilities,
                              ),
                            );
                        }}
                      >
                        {currentModels.map((model) => (
                          <SelectItem key={model.slug} value={model.slug}>
                            {notificationDisplayText(model.name)}
                          </SelectItem>
                        ))}
                      </AssignmentSelect>
                    )}
                  </TableCell>
                  <TableCell>
                    {sharedLocked ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <div
                              data-shared-backend-locked-effort={row.id}
                              // Focusable so keyboard users can reach the pool-control explanation.
                              tabIndex={0}
                              className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            />
                          }
                        >
                          <span className="min-w-0 truncate">{effort ? labels.effort : "—"}</span>
                          {effort ? (
                            <Badge
                              variant="outline"
                              className="h-4 shrink-0 border-border/70 bg-muted/60 px-1 py-0 text-[10px] font-medium leading-none text-muted-foreground"
                            >
                              Pool
                            </Badge>
                          ) : null}
                        </TooltipTrigger>
                        <ExplainerTooltip
                          text={`Effort is controlled at the Shared Backend pool level for ${labels.provider}.`}
                        />
                      </Tooltip>
                    ) : effort ? (
                      <AssignmentSelect
                        label={`Effort for ${labels.chat}`}
                        selectedLabel={labels.effort}
                        value={effortValue}
                        disabled={saving}
                        onValueChange={(value) =>
                          saveRow(assignEffort(selection, current, value, assignmentOptions))
                        }
                      >
                        {effort.options.map((option) => (
                          <SelectItem key={option.id} value={option.id}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </AssignmentSelect>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2 empty:mt-0">
        {saving || feedback ? (
          <p role="status" className="text-xs text-muted-foreground">
            {saving ? "Saving assignments…" : feedback}
          </p>
        ) : null}
        {!saving && resumingEnvironmentId !== null ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={stoppingResume}
            onClick={() => void stopResuming()}
          >
            {stoppingResume ? "Stopping…" : "Stop resuming"}
          </Button>
        ) : null}
      </div>
    </SettingsSection>
  );
}
