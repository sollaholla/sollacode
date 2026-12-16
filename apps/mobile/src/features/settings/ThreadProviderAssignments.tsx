import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  coerceSelectionForChatMode,
  selectModelWithHighEffort,
} from "@t3tools/client-runtime/state/model-selection";
import {
  isProviderSharedBackendSupported,
  isSharedBackendChatMode,
  isSharedBackendPoolThread,
  selectInstanceSharedBackendSummary,
  sharedBackendSettingsForThread,
} from "@t3tools/client-runtime/state/shared-backend-selectors";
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
import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import { MessageId, type ModelSelection, type ServerProvider } from "@t3tools/contracts";
import { RESUME_PROMPT } from "@t3tools/shared/resumePrompt";
import type { MenuAction } from "@react-native-menu/menu";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import { useCallback, useMemo, useRef, useState } from "react";
import { FlatList, Modal, Pressable, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/AppText";
import { ControlPill, ControlPillMenu } from "../../components/ControlPill";
import { ProviderIcon } from "../../components/ProviderIcon";
import { uuidv4 } from "../../lib/uuid";
import { defaultBulkResumeStore } from "../../state/composer/bulkResumeState";
import { useServerConfigs, useThreadShells } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { sharedBackendEnvironment } from "../../state/sharedBackend";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { vmAgentEnvironment } from "../../state/vmAgents";
import { resolveThreadListV2Status } from "../threads/threadListV2";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { useLatestRef } from "../../hooks/useLatestRef";

const STATUS = {
  ready: "Ready",
  approval: "Needs approval",
  input: "Needs input",
  paused: "Usage paused",
  failed: "Failed",
  working: "Working",
};
const providerName = formatAssignmentProviderName;
const accountName = formatAssignmentAccountName;

function MenuField({
  label,
  value,
  providerDriver,
  actions,
  onSelect,
  disabled,
}: {
  readonly label: string;
  readonly value?: string | undefined;
  readonly providerDriver?: string | undefined;
  readonly actions: MenuAction[];
  readonly onSelect: (id: string) => void;
  readonly disabled: boolean;
}) {
  return (
    <ControlPillMenu
      actions={disabled ? [] : actions}
      onPressAction={(event) => onSelect(event.nativeEvent.event)}
    >
      <ControlPill
        variant="pill"
        label={value ?? label}
        accessibilityLabel={value ? `${label}, ${value}` : label}
        icon="chevron.down"
        iconNode={providerDriver ? <ProviderIcon provider={providerDriver} /> : undefined}
        disabled={disabled || actions.length === 0}
      />
    </ControlPillMenu>
  );
}

const EMPTY_AGENTS_ATOM = Atom.make(AsyncResult.initial<never, never>(false)).pipe(
  Atom.withLabel("mobile-thread-provider-assignments:empty-agents"),
);

export function ThreadProviderAssignments() {
  const [open, setOpen] = useState(false);

  return (
    <SettingsSection title="Providers">
      <SettingsRow
        icon="slider.horizontal.3"
        label="Chat assignments"
        onPress={() => setOpen(true)}
      />
      {open ? <ThreadProviderAssignmentsModal onClose={() => setOpen(false)} /> : null}
    </SettingsSection>
  );
}

function ThreadProviderAssignmentsModal({ onClose }: { readonly onClose: () => void }) {
  const configs = useServerConfigs();
  const threads = useThreadShells();
  const [chosenEnvironmentId, chooseEnvironment] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [status, setStatus] = useState("");
  const [resumingEnvironmentId, setResumingEnvironmentId] = useState<
    EnvironmentThreadShell["environmentId"] | null
  >(null);
  const [stoppingResume, setStoppingResume] = useState(false);
  const [bulk, setBulk] = useState<BulkAssignmentDraft>({});
  const [expandedTitle, setExpandedTitle] = useState<string | null>(null);
  const insets = useSafeAreaInsets();
  const update = useAtomCommand(threadEnvironment.updateMetadata, { reportFailure: false });
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const resumePausedThreads = useAtomCommand(orchestrationEnvironment.resumePausedThreads, {
    reportFailure: false,
  });
  const stopResumingThreads = useAtomCommand(orchestrationEnvironment.stopResumingThreads, {
    reportFailure: false,
  });
  const config = useMemo(
    () =>
      [...configs.values()].find(
        (entry) => entry.environment.environmentId === chosenEnvironmentId,
      ) ?? configs.values().next().value,
    [chosenEnvironmentId, configs],
  );
  const activeEnvironmentId = config?.environment.environmentId ?? null;
  const agentsAtom = useMemo(
    () =>
      activeEnvironmentId
        ? vmAgentEnvironment.agents({ environmentId: activeEnvironmentId, input: {} })
        : null,
    [activeEnvironmentId],
  );
  const agentsResult = useAtomValue(agentsAtom ?? EMPTY_AGENTS_ATOM);
  const liveAgentThreadIds = useMemo(() => {
    if (!agentsAtom || !AsyncResult.isAsyncResult(agentsResult)) return null;
    const latest = Option.getOrNull(AsyncResult.value(agentsResult));
    if (latest?.type !== "snapshot") return null;
    return new Set(latest.agents.map((agent) => String(agent.threadId)));
  }, [agentsAtom, agentsResult]);
  const environmentThreads = useMemo(
    () => threads.filter((row) => row.environmentId === activeEnvironmentId),
    [activeEnvironmentId, threads],
  );
  const byId = useMemo(
    () => new Map(environmentThreads.map((row) => [String(row.id), row])),
    [environmentThreads],
  );
  // Apply walks its chats one at a time; each step reads the chat as it is by
  // then, which this render's map cannot tell it.
  const latestById = useLatestRef(byId);
  const assignable = useMemo(
    () =>
      environmentThreads.filter((row) =>
        isAssignableThread(row, {
          getThread: (id) => byId.get(id),
          liveAgentThreadIds,
        }),
      ),
    [byId, environmentThreads, liveAgentThreadIds],
  );
  const rows = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    return assignable
      .filter((row) => row.title.toLowerCase().includes(normalizedQuery))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }, [assignable, query]);
  const selectedRows = useMemo(
    () => assignable.filter((row) => selected.has(row.id)),
    [assignable, selected],
  );
  const providers = useMemo(() => config?.providers ?? [], [config?.providers]);
  const settings = config?.settings;
  const sharedBackendMode = isSharedBackendChatMode(settings);
  const sharedBackendSnapshot = useAtomValue(
    sharedBackendEnvironment.statusValueAtom(activeEnvironmentId),
  );
  const enabled = useMemo(() => providers.filter(assignableProvider), [providers]);
  const drivers = useMemo(
    () => [...new Set(enabled.map((provider) => provider.driver))],
    [enabled],
  );
  const byProviderId = useMemo(
    () => new Map(providers.map((provider) => [String(provider.instanceId), provider])),
    [providers],
  );
  const available = useCallback(
    (row: EnvironmentThreadShell, provider: ServerProvider) =>
      providerAllowedForThread(row, provider, config?.settings.threadModelPolicies, (id) =>
        byId.get(id),
      ),
    [byId, config?.settings.threadModelPolicies],
  );
  const source = useCallback(
    (row: EnvironmentThreadShell) => byProviderId.get(row.modelSelection.instanceId),
    [byProviderId],
  );

  async function save(
    targets: ReadonlyArray<EnvironmentThreadShell>,
    change: (row: EnvironmentThreadShell) => ModelSelection,
    unchanged = 0,
  ) {
    if (savingRef.current) return;
    const edits = targets
      .map((row) => ({ row, selection: change(row) }))
      .filter(
        ({ row, selection }) =>
          selection !== row.modelSelection ||
          runsOnAnotherInstance(row, selection) ||
          pausedOnAnotherInstance(row, selection),
      );
    if (edits.length === 0) return;
    savingRef.current = true;
    setSaving(true);
    setResumingEnvironmentId(null);
    try {
      const outcome = await applyThreadAssignments(edits, {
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
            if (result.value.queued > 0) {
              setResumingEnvironmentId(targetEnvironmentId);
              defaultBulkResumeStore.start({
                count: result.value.queued,
                mode: "switch",
                environmentIds: [targetEnvironmentId],
              });
            }
            return result.value.queued;
          }
          let resumed = 0;
          for (const { row, selection } of pausedRows) {
            const result = await startTurn({
              environmentId: row.environmentId,
              input: {
                threadId: row.id,
                message: {
                  messageId: MessageId.make(uuidv4()),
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
        latest: (row) => latestById.current.get(String(row.id)),
        newId: uuidv4,
        serverGuardsRunningTurn: config?.environment.capabilities.turnStartActiveTurnGuard === true,
      });
      setStatus(describeThreadAssignmentOutcome(outcome, unchanged));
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
      defaultBulkResumeStore.dismiss();
      setStatus(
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

  function targetProvider(row: EnvironmentThreadShell, id: string, byDriver: boolean) {
    return enabled
      .filter((provider) => (byDriver ? provider.driver === id : provider.instanceId === id))
      .map((provider) => available(row, provider))
      .find((provider) => provider.models.length > 0);
  }

  function changeProvider(
    targets: ReadonlyArray<EnvironmentThreadShell>,
    id: string,
    byDriver: boolean,
  ) {
    void save(targets, (row) => {
      const rowSettings = sharedBackendSettingsForThread(settings, row);
      if (byDriver && source(row)?.driver === id) {
        const current = source(row);
        return current
          ? assignProvider(row.modelSelection, current, { settings: rowSettings, providers })
          : row.modelSelection;
      }
      const target = targetProvider(row, id, byDriver);
      return target
        ? assignProvider(row.modelSelection, target, { settings: rowSettings, providers })
        : row.modelSelection;
    });
  }

  const bulkPlan = useMemo(
    () => buildBulkThreadAssignments(selectedRows, providers, available, bulk, { settings }),
    [available, bulk, providers, selectedRows, settings],
  );
  const driverSupportsSharedBackend = useCallback(
    (driver: string) =>
      enabled.some(
        (provider) => provider.driver === driver && isProviderSharedBackendSupported(provider),
      ),
    [enabled],
  );
  const bulkFields: ReadonlyArray<{
    field: BulkAssignmentField;
    label: string;
    keep: string;
    options: ReadonlyArray<{ id: string; label: string; subtitle?: string; driver?: string }>;
  }> = [
    {
      field: "provider",
      label: "Provider",
      keep: bulk.account ? "Selected account’s provider" : "Current provider",
      options: bulkPlan.providers.map((driver) => ({
        id: driver,
        label: providerName(driver),
        ...(sharedBackendMode
          ? {
              subtitle: driverSupportsSharedBackend(driver)
                ? "Shared Backend"
                : "Dedicated session",
            }
          : {}),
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
        ...(sharedBackendMode
          ? {
              subtitle: isProviderSharedBackendSupported(account)
                ? "Shared Backend"
                : "Dedicated session",
            }
          : {}),
        driver: account.driver,
      })),
    },
    { field: "model", label: "Model", keep: "Automatic model", options: bulkPlan.models },
    { field: "effort", label: "Effort", keep: "Automatic effort", options: bulkPlan.efforts },
  ];

  return (
    <Modal animationType="slide" presentationStyle="pageSheet" visible onRequestClose={onClose}>
      <View
        className="flex-1 bg-sheet px-4"
        style={{ paddingTop: insets.top + 8, paddingBottom: insets.bottom + 8 }}
      >
        <View className="flex-row items-center justify-between gap-3 border-b border-border pb-2">
          <Text accessibilityRole="header" className="text-xl font-t3-bold text-foreground">
            Chat assignments
          </Text>
          <ControlPill icon="xmark" accessibilityLabel="Close chat assignments" onPress={onClose} />
        </View>
        <Text className="my-2 text-xs text-foreground-muted">
          {sharedBackendMode
            ? "Shared Backend is active. Main chats on supporting providers use their shared model (edit in Settings → Chat Mode). Side chats, agents, Vibe chats and other providers keep dedicated sessions."
            : "Assignments apply to the next turn in each chat."}
        </Text>
        {configs.size > 1 ? (
          <MenuField
            label="Environment"
            value={notificationDisplayText(config?.environment.label ?? "Environment")}
            disabled={saving}
            actions={[...configs.values()].map((entry) => ({
              id: entry.environment.environmentId,
              title: notificationDisplayText(entry.environment.label),
            }))}
            onSelect={(id) => {
              chooseEnvironment(id);
              setSelected(new Set());
              setBulk({});
              setStatus("");
              setResumingEnvironmentId(null);
            }}
          />
        ) : null}
        <TextInput
          accessibilityLabel="Filter chats"
          placeholder="Filter chats"
          value={query}
          onChangeText={setQuery}
          className="my-2 min-h-11 rounded-xl border border-border bg-card px-3 text-foreground"
          placeholderTextColorClassName="accent-placeholder"
        />
        <View className="mb-2 flex-row flex-wrap items-center gap-2">
          <ControlPill
            variant="pill"
            label="Select results"
            disabled={saving || rows.length === 0}
            onPress={() => setSelected(new Set([...selected, ...rows.map((row) => row.id)]))}
          />
          {selectedRows.length > 0 ? (
            <>
              <Text className="text-xs text-foreground-muted">{selectedRows.length} selected</Text>
              {bulkFields.map(({ field, label, keep, options }) => {
                const value = bulk[field] ?? "";
                const choice = options.find((option) => option.id === value);
                return (
                  <MenuField
                    key={field}
                    label={`Bulk ${label.toLowerCase()}`}
                    value={choice?.label ?? (value ? "Unavailable" : keep)}
                    providerDriver={choice?.driver}
                    disabled={saving || (options.length === 0 && !value)}
                    actions={[{ id: "", label: keep }, ...options].map((option) => ({
                      id: option.id,
                      title: option.label,
                      ...("subtitle" in option && option.subtitle
                        ? { subtitle: option.subtitle }
                        : {}),
                      state: option.id === value ? "on" : "off",
                    }))}
                    onSelect={(id) => setBulk((draft) => changeBulkAssignment(draft, field, id))}
                  />
                );
              })}
              <ControlPill
                variant="primary"
                label={
                  bulkPlan.changes.length > 0 && bulkPlan.changes.length < selectedRows.length
                    ? `Apply (${bulkPlan.changes.length} of ${selectedRows.length})`
                    : "Apply"
                }
                disabled={saving || bulkPlan.changes.length === 0}
                onPress={() => {
                  const edits = new Map(
                    bulkPlan.changes.map(({ row, selection }) => [row.id, selection]),
                  );
                  void save(
                    selectedRows,
                    (row) => edits.get(row.id) ?? row.modelSelection,
                    selectedRows.length - edits.size,
                  );
                }}
              />
              <ControlPill
                variant="pill"
                label="Clear"
                disabled={saving}
                onPress={() => {
                  setSelected(new Set());
                  setBulk({});
                }}
              />
            </>
          ) : null}
        </View>
        {saving || status || resumingEnvironmentId !== null ? (
          <View className="mb-2 flex-row flex-wrap items-center gap-2">
            {saving || status ? (
              <Text accessibilityLiveRegion="polite" className="text-xs text-foreground-muted">
                {saving ? "Saving assignments…" : status}
              </Text>
            ) : null}
            {!saving && resumingEnvironmentId !== null ? (
              <ControlPill
                variant="pill"
                label={stoppingResume ? "Stopping…" : "Stop resuming"}
                disabled={stoppingResume}
                onPress={() => void stopResuming()}
              />
            ) : null}
          </View>
        ) : null}
        <FlatList
          className="flex-1"
          data={rows}
          keyExtractor={(row) => row.id}
          ListEmptyComponent={
            <Text className="py-6 text-center text-foreground-muted">No matching chats.</Text>
          }
          ItemSeparatorComponent={<View className="h-px bg-border" />}
          renderItem={({ item: row }) => {
            const provider = source(row);
            // Side chats, agents and other dedicated-only chats keep their own model.
            const rowSharedBackendMode = sharedBackendMode && isSharedBackendPoolThread(row);
            const providerUsesSharedBackend =
              rowSharedBackendMode && isProviderSharedBackendSupported(provider);
            const modelSelection = providerUsesSharedBackend
              ? coerceSelectionForChatMode(row.modelSelection, { settings, providers })
              : row.modelSelection;
            const sharedSummary =
              rowSharedBackendMode && provider
                ? selectInstanceSharedBackendSummary(sharedBackendSnapshot, settings, provider)
                : null;
            const rowAccounts = providers.filter((account) => account.driver === provider?.driver);
            const models = provider ? available(row, provider).models : [];
            const effort = effortForSelection(modelSelection, provider);
            const effortValue = modelSelection.options?.find(
              (option) => option.id === effort?.id,
            )?.value;
            const effortLabel =
              effort?.options.find((option) => option.id === effortValue)?.label ??
              effort?.options.find((option) => option.isDefault)?.label;
            const isSelected = selected.has(row.id);
            return (
              <View className="gap-2 py-3">
                <View className="flex-row items-start">
                  <Pressable
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: isSelected, disabled: saving }}
                    accessibilityLabel={`Select ${notificationDisplayText(row.title)}`}
                    disabled={saving}
                    className="size-11 items-center justify-center"
                    onPress={() => {
                      const next = new Set(selected);
                      if (isSelected) next.delete(row.id);
                      else next.add(row.id);
                      setSelected(next);
                    }}
                  >
                    <View
                      className={`size-5 items-center justify-center rounded border ${isSelected ? "border-primary bg-primary" : "border-border"}`}
                    >
                      {isSelected ? (
                        <Text className="text-xs text-primary-foreground">✓</Text>
                      ) : null}
                    </View>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: expandedTitle === row.id }}
                    onPress={() => setExpandedTitle(expandedTitle === row.id ? null : row.id)}
                    className="min-h-11 min-w-0 flex-1 justify-center"
                  >
                    <Text
                      numberOfLines={expandedTitle === row.id ? undefined : 1}
                      className="font-t3-bold text-foreground"
                    >
                      {notificationDisplayText(row.title)}
                    </Text>
                    <View className="flex-row flex-wrap items-center gap-1.5">
                      <Text className="text-xs text-foreground-muted">
                        {STATUS[resolveThreadListV2Status(row)]} ·{" "}
                        {expandedTitle === row.id ? "▴" : "▾"}
                      </Text>
                      {sharedSummary ? (
                        <View
                          className={`rounded-full px-1.5 py-0.5 ${sharedSummary.supported ? "bg-primary/15" : "bg-subtle-strong"}`}
                        >
                          <Text
                            className={`text-[10px] font-t3-semibold ${sharedSummary.supported ? "text-primary" : "text-foreground-muted"}`}
                          >
                            {sharedSummary.supported
                              ? `Shared · ${sharedSummary.badgeText}`
                              : "Dedicated"}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  </Pressable>
                </View>
                <View className="flex-row flex-wrap gap-2 pl-2">
                  <MenuField
                    label="Provider"
                    value={provider ? providerName(provider.driver) : "Unavailable"}
                    providerDriver={provider?.driver}
                    disabled={saving}
                    actions={drivers
                      .filter((id) => targetProvider(row, id, true))
                      .map((id) => ({
                        id,
                        title: providerName(id),
                        ...(rowSharedBackendMode
                          ? {
                              subtitle: driverSupportsSharedBackend(id)
                                ? "Shared Backend"
                                : "Dedicated session",
                            }
                          : {}),
                        state: provider?.driver === id ? "on" : "off",
                      }))}
                    onSelect={(id) => changeProvider([row], id, true)}
                  />
                  <MenuField
                    label="Account"
                    value={provider ? accountName(provider, rowAccounts) : "Unavailable"}
                    disabled={saving}
                    actions={rowAccounts
                      .filter((account) => targetProvider(row, account.instanceId, false))
                      .map((account) => ({
                        id: account.instanceId,
                        title: accountName(account, rowAccounts),
                        ...(rowSharedBackendMode
                          ? {
                              subtitle: isProviderSharedBackendSupported(account)
                                ? "Shared Backend"
                                : "Dedicated session",
                            }
                          : {}),
                        state: account.instanceId === provider?.instanceId ? "on" : "off",
                      }))}
                    onSelect={(id) => changeProvider([row], id, false)}
                  />
                  <MenuField
                    label={providerUsesSharedBackend ? "Shared model" : "Model"}
                    value={
                      models.find((model) => model.slug === modelSelection.model)?.name ??
                      modelSelection.model
                    }
                    disabled={
                      saving ||
                      !provider ||
                      !assignableProvider(provider) ||
                      providerUsesSharedBackend
                    }
                    actions={models.map((model) => ({
                      id: model.slug,
                      title: model.name,
                      state: model.slug === modelSelection.model ? "on" : "off",
                    }))}
                    onSelect={(id) => {
                      const model = models.find((entry) => entry.slug === id);
                      if (model)
                        void save([row], () =>
                          selectModelWithHighEffort(
                            modelSelection,
                            { instanceId: modelSelection.instanceId, model: model.slug },
                            model.capabilities,
                            rowSharedBackendMode ? { settings, providers } : undefined,
                          ),
                        );
                    }}
                  />
                  {effort ? (
                    <MenuField
                      label={providerUsesSharedBackend ? "Shared effort" : "Effort"}
                      value={effortLabel}
                      disabled={saving || providerUsesSharedBackend}
                      actions={effort.options.map((option) => ({
                        id: option.id,
                        title: option.label,
                        state: option.label === effortLabel ? "on" : "off",
                      }))}
                      onSelect={(id) =>
                        void save([row], () =>
                          assignEffort(modelSelection, provider, id, { settings, providers }),
                        )
                      }
                    />
                  ) : null}
                </View>
              </View>
            );
          }}
        />
      </View>
    </Modal>
  );
}
