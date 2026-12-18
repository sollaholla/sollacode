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
import { useEffect, useMemo, useState, useSyncExternalStore, useRef, type RefObject } from "react";
import { Alert, Pressable, View, type ScrollView } from "react-native";
import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

function Action({
  label,
  run,
  disabled = false,
  danger = false,
}: {
  label: string;
  run: () => void;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      hitSlop={5}
      disabled={disabled}
      className={
        "self-start rounded-lg border border-border px-3 py-1.5 active:opacity-60 " +
        (disabled ? "opacity-50" : "")
      }
      onPress={run}
    >
      <Text
        className={
          danger ? "text-sm font-t3-bold text-red-500" : "text-sm font-t3-medium text-foreground"
        }
      >
        {label}
      </Text>
    </Pressable>
  );
}
export function ProjectStorageBrowser({
  project,
  scroll,
}: {
  project: ProjectOverview["project"];
  scroll: RefObject<ScrollView | null>;
}) {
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
  const top = useRef(0);
  useEffect(() => {
    if (visible) scroll.current?.scrollTo({ y: Math.max(0, top.current - 72), animated: false });
  }, [
    visible,
    scroll,
    review,
    receipt,
    file,
    notice,
    folder,
    offset,
    listing?.candidateOffset,
    cleanup,
  ]);
  const { candidates, valid, emptyMessage, reviewLabel, range, previous, next } = storageOptions(
    state,
    Date.now(),
  );
  const open = () =>
    Alert.alert("Show project files?", storageWarning, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Show files",
        onPress: () => {
          setVisible(true);
          void browser.browse("");
        },
      },
    ]);
  const up = folder.split("/").slice(0, -1).join("/");
  return (
    <View
      onLayout={(event) => {
        top.current = event.nativeEvent.layout.y;
      }}
    >
      <SettingsSection title="Project files" card>
        <View className="gap-3 p-4">
          {!visible ? (
            <>
              <Text className="text-sm text-foreground-secondary">
                Explore folders by size, preview files and review cache cleanup.
              </Text>
              <View className="flex-row">
                <Action label="Browse files" run={open} />
              </View>
            </>
          ) : (
            <>
              <View className="flex-row flex-wrap gap-3">
                {!!folder && (
                  <Action
                    label="Up"
                    disabled={!!busy}
                    run={() => {
                      setCleanup(false);
                      void browser.browse(up);
                    }}
                  />
                )}
                {busy === "scan" ? (
                  <Action label="Cancel scan" run={browser.cancel} />
                ) : (
                  <Action
                    label="Refresh"
                    disabled={!!busy}
                    run={() => void browser.browse(folder)}
                  />
                )}
                <Action
                  label="Close"
                  disabled={busy === "delete"}
                  run={() => {
                    browser.close();
                    setVisible(false);
                    setCleanup(false);
                  }}
                />
                {listing?.done && !file && (
                  <Action
                    label={cleanup ? "Show files" : reviewLabel}
                    disabled={!!busy}
                    run={() => {
                      browser.dismiss();
                      setCleanup(!cleanup);
                    }}
                  />
                )}
              </View>
              <Text className="text-sm font-t3-medium text-foreground">/{folder}</Text>
              {busy && (
                <Text accessibilityLiveRegion="polite" className="text-sm text-foreground">
                  {busy === "scan"
                    ? "Scanning…"
                    : busy === "delete"
                      ? "Rechecking and removing…"
                      : "Loading…"}
                </Text>
              )}
              {notice && (
                <Text accessibilityRole="alert" className="text-sm text-red-500">
                  {notice}
                </Text>
              )}
              {listing && (
                <Text className="text-xs text-foreground-secondary">{storageSummary(listing)}</Text>
              )}
              {receipt && (
                <Text accessibilityLiveRegion="polite" className="text-sm text-foreground">
                  {storageReceipt(receipt)}
                </Text>
              )}
              {file ? (
                <>
                  <Action label="Back to files" run={browser.dismiss} />
                  <Text className="text-sm text-foreground">{file.entry.path}</Text>
                  <Text className="text-xs text-foreground-secondary">
                    {storageDetail(file.entry)} · Modified{" "}
                    {new Date(file.entry.modified).toLocaleString()}
                  </Text>
                  <Text selectable className="text-xs text-foreground">
                    {file.preview || "Empty file"}
                  </Text>
                </>
              ) : cleanup && listing?.done ? (
                review ? (
                  <>
                    <Text
                      accessibilityRole="alert"
                      className="text-sm font-t3-bold text-foreground"
                    >
                      Dry run · {formatByteSize(review.estimated)} estimated savings
                    </Text>
                    <Text className="text-sm text-foreground">
                      These exact files will be permanently deleted. Confirmation expires in one
                      minute.
                    </Text>
                    {review.targets.map((item) => (
                      <Text key={item.path} className="text-xs text-foreground">
                        {item.path} · {formatByteSize(item.bytes)}
                      </Text>
                    ))}
                    <View className="flex-row flex-wrap gap-3">
                      <Action label="Cancel" run={browser.dismiss} />
                      <Action
                        danger
                        label={"Delete " + review.targets.length + " permanently"}
                        run={() => void browser.confirm()}
                      />
                    </View>
                  </>
                ) : !candidates.length ? (
                  <Text className="text-sm text-foreground-secondary">{emptyMessage}</Text>
                ) : (
                  <>
                    <Text className="text-xs text-foreground-secondary">
                      {storageLimits} Changing a filter clears the selection.
                    </Text>
                    {(["days", "keep", "exclude"] as const).map((key) => {
                      const label =
                        key === "days"
                          ? "Minimum days"
                          : key === "keep"
                            ? "Keep newest"
                            : "Exclude path containing";
                      return (
                        <View key={key} className="gap-1">
                          <Text className="text-xs text-foreground-secondary">{label}</Text>
                          <TextInput
                            accessibilityLabel={label}
                            className="rounded-lg border border-border px-2 py-1 text-sm text-foreground"
                            editable={!busy}
                            keyboardType={key === "exclude" ? "default" : "number-pad"}
                            value={state[key]}
                            onChangeText={(value) => browser.limits({ [key]: value })}
                          />
                        </View>
                      );
                    })}
                    {range && (
                      <View className="flex-row flex-wrap items-center gap-2">
                        {previous !== null && (
                          <Action
                            label="Previous caches"
                            disabled={!!busy}
                            run={() => void browser.candidatePage(previous)}
                          />
                        )}
                        <Text
                          accessibilityLiveRegion="polite"
                          className="text-xs text-foreground-secondary"
                        >
                          {range}
                        </Text>
                        {next !== null && (
                          <Action
                            label="Next caches"
                            disabled={!!busy}
                            run={() => void browser.candidatePage(next)}
                          />
                        )}
                      </View>
                    )}
                    <Action
                      label={"Dry run (" + selected.length + ")"}
                      disabled={!valid || !selected.length || !!busy}
                      run={() => void browser.review()}
                    />
                    {candidates.map(({ entry, label, protectedBy }) => {
                      const checked = selected.includes(entry.path);
                      const disabled =
                        !!busy || !!protectedBy || (selected.length >= 20 && !checked);
                      return (
                        <Pressable
                          key={entry.path}
                          accessibilityRole="button"
                          accessibilityLabel={entry.path + ", " + label}
                          accessibilityState={{ selected: checked, disabled }}
                          disabled={disabled}
                          hitSlop={8}
                          onPress={() => browser.toggle(entry.path)}
                          className="gap-1 py-1"
                        >
                          <Text className="text-sm text-foreground">
                            {checked ? "✓ Selected ·" : "Select ·"} {entry.path}
                          </Text>
                          <Text className="text-xs text-foreground-secondary">{label}</Text>
                        </Pressable>
                      );
                    })}
                  </>
                )
              ) : (
                listing && (
                  <>
                    {!listing.entries.length && listing.done && (
                      <Text className="text-sm text-foreground-secondary">Empty folder</Text>
                    )}
                    {listing.entries.map((item) => (
                      <Pressable
                        key={item.path}
                        accessibilityRole="button"
                        accessibilityHint={item.kind === "folder" ? "Open folder" : "Inspect file"}
                        className="flex-row items-center gap-2 border-t border-border pt-3 active:opacity-60"
                        disabled={!!busy || item.kind === "skipped"}
                        onPress={() => {
                          setCleanup(false);
                          void (item.kind === "folder"
                            ? browser.browse(item.path)
                            : browser.inspect(item.path));
                        }}
                      >
                        <Text className="flex-1 text-sm text-foreground">
                          {item.path.split("/").pop()}
                          {item.kind === "folder" ? "/" : ""}
                        </Text>
                        <Text className="max-w-[45%] text-right text-xs text-foreground-secondary">
                          {storageDetail(item)}
                        </Text>
                      </Pressable>
                    ))}
                    {listing.done && listing.folders > storagePageSize && (
                      <View className="flex-row flex-wrap gap-3">
                        {offset > 0 && (
                          <Action
                            label="Previous"
                            disabled={!!busy}
                            run={() => void browser.page(offset - storagePageSize)}
                          />
                        )}
                        {offset + storagePageSize < listing.folders && (
                          <Action
                            label="Next"
                            disabled={!!busy}
                            run={() => void browser.page(offset + storagePageSize)}
                          />
                        )}
                      </View>
                    )}
                  </>
                )
              )}
            </>
          )}
        </View>
      </SettingsSection>
    </View>
  );
}
