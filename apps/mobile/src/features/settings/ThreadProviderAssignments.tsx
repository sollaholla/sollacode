import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { selectModelWithHighEffort } from "@t3tools/client-runtime/state/model-selection";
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
  isAssignableThread,
  providerAllowedForThread,
  runsOnAnotherInstance,
} from "@t3tools/client-runtime/state/thread-provider-assignments";
import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import { isThreadUsageLocked } from "@t3tools/client-runtime/state/thread-activity";
import type { ModelSelection, ServerProvider } from "@t3tools/contracts";
import type { MenuAction } from "@react-native-menu/menu";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useMemo, useRef, useState } from "react";
import { FlatList, Modal, Pressable, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/AppText";
import { ControlPill, ControlPillMenu } from "../../components/ControlPill";
import { ProviderIcon } from "../../components/ProviderIcon";
import { uuidv4 } from "../../lib/uuid";
import { useServerConfigs, useThreadShells } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { vmAgentEnvironment } from "../../state/vmAgents";
import { resolveThreadListV2Status } from "../threads/threadListV2";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";

const STATUS = {
  ready: "Ready",
  approval: "Needs approval",
  input: "Needs input",
  failed: "Failed",
  working: "Working",
};
const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  codex: "Codex",
  claudeAgent: "Claude",
  antigravity: "Antigravity",
  cursor: "Cursor",
  grok: "Grok",
  opencode: "OpenCode",
  deepcode: "DeepCode",
  muse: "Muse",
  kimi: "Kimi",
};

function providerName(driver: string): string {
  return PROVIDER_NAMES[driver] ?? notificationDisplayText(driver);
}

function accountName(provider: ServerProvider, accounts: ReadonlyArray<ServerProvider>) {
  const name = provider.displayName;
  return name && !/[.@:]/.test(name) && name !== providerName(provider.driver)
    ? name
    : `Account ${accounts.findIndex((entry) => entry.instanceId === provider.instanceId) + 1}`;
}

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

export function ThreadProviderAssignments() {
  const configs = useServerConfigs();
  const threads = useThreadShells();
  const [open, setOpen] = useState(false);
  const [chosenEnvironmentId, chooseEnvironment] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [status, setStatus] = useState("");
  const [bulk, setBulk] = useState<BulkAssignmentDraft>({});
  const [expandedTitle, setExpandedTitle] = useState<string | null>(null);
  const insets = useSafeAreaInsets();
  const update = useAtomCommand(threadEnvironment.updateMetadata, { reportFailure: false });
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const config =
    [...configs.values()].find(
      (entry) => entry.environment.environmentId === chosenEnvironmentId,
    ) ?? configs.values().next().value;
  const activeEnvironmentId = config?.environment.environmentId ?? null;
  const agentsAtom = useMemo(
    () =>
      activeEnvironmentId
        ? vmAgentEnvironment.agents({ environmentId: activeEnvironmentId, input: {} })
        : null,
    [activeEnvironmentId],
  );
  const agentsResult = useAtomValue(
    agentsAtom ??
      vmAgentEnvironment.agents({
        environmentId: (activeEnvironmentId ?? "__none__") as NonNullable<
          typeof activeEnvironmentId
        >,
        input: {},
      }),
  );
  const liveAgentThreadIds = useMemo(() => {
    if (!agentsAtom || !AsyncResult.isAsyncResult(agentsResult)) return null;
    const latest = Option.getOrNull(AsyncResult.value(agentsResult));
    if (latest?.type !== "snapshot") return null;
    return new Set(latest.agents.map((agent) => String(agent.threadId)));
  }, [agentsAtom, agentsResult]);
  const environmentThreads = threads.filter((row) => row.environmentId === activeEnvironmentId);
  const byId = new Map(environmentThreads.map((row) => [String(row.id), row]));
  // Apply walks its chats one at a time; each step reads the chat as it is by
  // then, which this render's map cannot tell it.
  const latestById = useRef(byId);
  latestById.current = byId;
  const assignable = environmentThreads.filter((row) =>
    isAssignableThread(row, {
      getThread: (id) => byId.get(id),
      liveAgentThreadIds,
    }),
  );
  const rows = assignable
    .filter((row) => row.title.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const selectedRows = assignable.filter((row) => selected.has(row.id));
  const providers = config?.providers ?? [];
  const enabled = providers.filter(assignableProvider);
  const drivers = [...new Set(enabled.map((provider) => provider.driver))];
  const byProviderId = new Map(
    providers.map((provider) => [String(provider.instanceId), provider]),
  );
  const available = (row: EnvironmentThreadShell, provider: ServerProvider) =>
    providerAllowedForThread(row, provider, config?.settings.threadModelPolicies, (id) =>
      byId.get(id),
    );
  const source = (row: EnvironmentThreadShell) => byProviderId.get(row.modelSelection.instanceId);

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
          selection !== row.modelSelection || runsOnAnotherInstance(row, selection),
      );
    if (edits.length === 0) return;
    savingRef.current = true;
    setSaving(true);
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
      if (byDriver && source(row)?.driver === id) return row.modelSelection;
      const target = targetProvider(row, id, byDriver);
      return target ? assignProvider(row.modelSelection, target) : row.modelSelection;
    });
  }

  const bulkPlan = buildBulkThreadAssignments(selectedRows, providers, available, bulk);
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
    <SettingsSection title="Providers">
      <SettingsRow
        icon="slider.horizontal.3"
        label="Chat assignments"
        onPress={() => setOpen(true)}
      />
      {open ? (
        <Modal
          animationType="slide"
          presentationStyle="pageSheet"
          visible
          onRequestClose={() => setOpen(false)}
        >
          <View
            className="flex-1 bg-sheet px-4"
            style={{ paddingTop: insets.top + 8, paddingBottom: insets.bottom + 8 }}
          >
            <View className="flex-row items-center justify-between gap-3 border-b border-border pb-2">
              <Text accessibilityRole="header" className="text-xl font-t3-bold text-foreground">
                Chat assignments
              </Text>
              <ControlPill
                icon="xmark"
                accessibilityLabel="Close chat assignments"
                onPress={() => setOpen(false)}
              />
            </View>
            <Text className="my-2 text-xs text-foreground-muted">
              Assignments apply to the next turn in each chat.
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
                  <Text className="text-xs text-foreground-muted">
                    {selectedRows.length} selected
                  </Text>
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
                          state: option.id === value ? "on" : "off",
                        }))}
                        onSelect={(id) =>
                          setBulk((draft) => changeBulkAssignment(draft, field, id))
                        }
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
            {saving || status ? (
              <Text accessibilityLiveRegion="polite" className="mb-2 text-xs text-foreground-muted">
                {saving ? "Saving assignments…" : status}
              </Text>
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
                const modelSelection = row.modelSelection;
                const provider = source(row);
                const rowAccounts = providers.filter(
                  (account) => account.driver === provider?.driver,
                );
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
                        <Text className="text-xs text-foreground-muted">
                          {isThreadUsageLocked(row)
                            ? "Usage paused"
                            : STATUS[resolveThreadListV2Status(row)]}{" "}
                          · {expandedTitle === row.id ? "▴" : "▾"}
                        </Text>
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
                            state: account.instanceId === provider?.instanceId ? "on" : "off",
                          }))}
                        onSelect={(id) => changeProvider([row], id, false)}
                      />
                      <MenuField
                        label="Model"
                        value={
                          models.find((model) => model.slug === modelSelection.model)?.name ??
                          modelSelection.model
                        }
                        disabled={saving || !provider || !assignableProvider(provider)}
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
                              ),
                            );
                        }}
                      />
                      {effort ? (
                        <MenuField
                          label="Effort"
                          value={effortLabel}
                          disabled={saving}
                          actions={effort.options.map((option) => ({
                            id: option.id,
                            title: option.label,
                            state: option.label === effortLabel ? "on" : "off",
                          }))}
                          onSelect={(id) =>
                            void save([row], () => assignEffort(modelSelection, provider, id))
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
      ) : null}
    </SettingsSection>
  );
}
