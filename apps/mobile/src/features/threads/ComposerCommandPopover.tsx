import { ThreadId, type EnvironmentId } from "@t3tools/contracts";
import type { ComposerResourceMentionItem } from "@t3tools/shared/composerReferenceSearch";
import { useAtomCommand } from "../../state/use-atom-command";
import { previewEnvironment } from "../../state/preview";
import { isLiquidGlassSupported, LiquidGlassView } from "@callstack/liquid-glass";
import type { SollaFeatureMentionItem } from "@t3tools/shared/sollaFeatureMentions";
import type { SollaToolMentionItem } from "@t3tools/shared/sollaToolMentions";
import type { ComposerReference } from "@t3tools/shared/composerReferences";
import type { ComposerTriggerKind } from "@t3tools/shared/composerTrigger";
import type { ServerProviderSkill, ServerProviderSlashCommand } from "@t3tools/contracts";
import { SymbolView } from "../../components/AppSymbol";
import { Fragment, memo, useEffect, useState } from "react";
import { Image, Pressable, ScrollView, useColorScheme, View, type ViewStyle } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { PierreEntryIcon } from "../../components/PierreEntryIcon";
import { useThemeColor } from "../../lib/useThemeColor";
export type ComposerCommandItem =
  | SollaFeatureMentionItem
  | SollaToolMentionItem
  | ComposerResourceMentionItem
  | {
      readonly id: string;
      readonly type: "path";
      readonly path: string;
      readonly kind: "file" | "directory";
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "chat" | "project" | "environment";
      readonly reference: ComposerReference;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "slash-command";
      readonly command: string;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "provider-slash-command";
      readonly command: ServerProviderSlashCommand;
      readonly label: string;
      readonly description: string;
    }
  | {
      readonly id: string;
      readonly type: "skill";
      readonly skill: ServerProviderSkill;
      readonly label: string;
      readonly description: string;
    };

interface ComposerCommandPopoverProps {
  readonly items: ReadonlyArray<ComposerCommandItem>;
  readonly environmentId: EnvironmentId;
  readonly triggerKind: ComposerTriggerKind | null;
  readonly isLoading: boolean;
  readonly onSelect: (item: ComposerCommandItem) => void;
}

function PopoverSurface(props: {
  readonly children: React.ReactNode;
  readonly isDarkMode: boolean;
  readonly style?: ViewStyle;
}) {
  const baseStyle: ViewStyle = {
    borderRadius: 16,
    overflow: "hidden",
    ...props.style,
  };

  if (isLiquidGlassSupported) {
    return (
      <LiquidGlassView
        effect="clear"
        interactive={false}
        tintColor={props.isDarkMode ? "rgba(30,30,32,0.95)" : "rgba(255,255,255,0.92)"}
        colorScheme={props.isDarkMode ? "dark" : "light"}
        style={baseStyle}
      >
        {props.children}
      </LiquidGlassView>
    );
  }

  return (
    <View
      style={[
        baseStyle,
        {
          backgroundColor: props.isDarkMode ? "rgba(44,44,46,0.96)" : "rgba(255,255,255,0.96)",
          borderWidth: 1,
          borderColor: props.isDarkMode ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.06)",
        },
      ]}
    >
      {props.children}
    </View>
  );
}

function itemIcon(item: ComposerCommandItem) {
  switch (item.type) {
    case "chat":
      return "text.bubble" as const;
    case "project":
      return "folder" as const;
    case "environment":
      return "desktopcomputer" as const;
    case "artifact":
      return "cube" as const;
    case "tab":
      return "globe" as const;
    case "slash-command":
    case "provider-slash-command":
      return "terminal" as const;
    case "solla-feature":
      return { ios: "sparkles", android: "auto_awesome" } as const;
    case "solla-tool":
      return "wrench" as const;
    case "skill":
      return "cube" as const;
    case "path":
      return null;
  }
}

function sectionLabelForItem(item: ComposerCommandItem): string {
  switch (item.type) {
    case "chat":
      return "Chats";
    case "project":
      return "Projects";
    case "environment":
      return "Environments";
    case "artifact":
      return "Artifacts";
    case "tab":
      return "Browser tabs";
    case "path":
      return "Files";
    case "solla-feature":
      return "Solla features";
    case "solla-tool":
      return "Solla tools";
    case "skill":
      return "Skills";
    case "slash-command":
    case "provider-slash-command":
      return "Commands";
  }
}

function emptyText(triggerKind: ComposerTriggerKind | null, isLoading: boolean): string {
  if (isLoading) {
    return triggerKind === "path" ? "Searching files…" : "Loading…";
  }
  switch (triggerKind) {
    case "path":
      return "No matching tools, artifacts, tabs, chats, projects, environments, or files.";
    case "skill":
      return "No skills found.";
    case "slash-command":
      return "No matching commands.";
    default:
      return "No results.";
  }
}

const CommandRow = memo(function CommandRow(props: {
  readonly item: ComposerCommandItem;
  readonly onPress: () => void;
  readonly isLast: boolean;
}) {
  const iconName = itemIcon(props.item);
  const iconColor = String(useThemeColor("--color-icon-muted"));
  const borderColor = String(useThemeColor("--color-border"));

  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        paddingHorizontal: 14,
        paddingVertical: 10,
        gap: 10,
        opacity: pressed ? 0.6 : 1,
        borderBottomWidth: props.isLast ? 0 : 0.5,
        borderBottomColor: borderColor,
      })}
    >
      {props.item.type === "path" ? (
        <PierreEntryIcon path={props.item.path} kind={props.item.kind} size={16} />
      ) : iconName ? (
        <SymbolView name={iconName} size={14} tintColor={iconColor} type="monochrome" />
      ) : null}
      <Text className="shrink text-base font-t3-medium text-foreground" numberOfLines={1}>
        {props.item.label}
      </Text>
      {props.item.description ? (
        <Text
          className="min-w-0 flex-1 text-xs text-foreground-muted"
          numberOfLines={props.item.type === "solla-feature" ? 2 : 1}
        >
          {props.item.type === "solla-tool" ? (
            <>
              Reference the <Text className="font-mono">{props.item.referenceName}</Text> tool to
              your agent
            </>
          ) : (
            props.item.description
          )}
        </Text>
      ) : null}
    </Pressable>
  );
});

export const ComposerCommandPopover = memo(function ComposerCommandPopover(
  props: ComposerCommandPopoverProps,
) {
  const isDarkMode = useColorScheme() === "dark";
  const iconColor = String(useThemeColor("--color-icon-muted"));
  const [previewedItemId, setPreviewedItemId] = useState<string | null>(null);

  return (
    <PopoverSurface isDarkMode={isDarkMode}>
      {props.items.length > 0 ? (
        <ScrollView
          className="max-h-[220px]"
          keyboardShouldPersistTaps="always"
          showsVerticalScrollIndicator={false}
        >
          {props.items.map((item, index) => {
            const label = sectionLabelForItem(item);
            const prevItem = index > 0 ? props.items[index - 1] : null;
            const showHeader = !prevItem || sectionLabelForItem(prevItem) !== label;
            const nextItem = index + 1 < props.items.length ? props.items[index + 1] : null;
            const isSectionLast = !nextItem || sectionLabelForItem(nextItem) !== label;
            return (
              <Fragment key={item.id}>
                {showHeader ? (
                  <View
                    className={
                      index === 0
                        ? "px-3.5 pt-2.5 pb-1"
                        : "border-t border-border px-3.5 pt-2.5 pb-1"
                    }
                  >
                    <Text className="text-3xs font-t3-bold tracking-[0.8px] uppercase text-foreground-muted">
                      {label}
                    </Text>
                  </View>
                ) : null}
                {item.type === "tab" && item.reference.threadId ? (
                  <>
                    <View className="flex-row items-center">
                      <View className="min-w-0 flex-1">
                        <CommandRow
                          item={item}
                          onPress={() => props.onSelect(item)}
                          isLast={isSectionLast}
                        />
                      </View>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`Preview ${item.label}`}
                        accessibilityState={{ expanded: previewedItemId === item.id }}
                        className="px-3 py-2.5 active:opacity-60"
                        onPress={() =>
                          setPreviewedItemId((current) => (current === item.id ? null : item.id))
                        }
                      >
                        <SymbolView name="eye" size={15} tintColor={iconColor} type="monochrome" />
                      </Pressable>
                    </View>
                    {previewedItemId === item.id ? (
                      <BrowserTabMentionThumbnail
                        environmentId={props.environmentId}
                        threadId={item.reference.threadId}
                        tabId={item.reference.id}
                      />
                    ) : null}
                  </>
                ) : (
                  <CommandRow
                    item={item}
                    onPress={() => props.onSelect(item)}
                    isLast={isSectionLast}
                  />
                )}
              </Fragment>
            );
          })}
        </ScrollView>
      ) : (
        <View className="px-3.5 py-2.5">
          <Text className="text-xs text-foreground-tertiary">
            {emptyText(props.triggerKind, props.isLoading)}
          </Text>
        </View>
      )}
    </PopoverSurface>
  );
});

function BrowserTabMentionThumbnail(props: {
  environmentId: EnvironmentId;
  threadId: string;
  tabId: string;
}) {
  const { environmentId, threadId, tabId } = props;
  const capture = useAtomCommand(previewEnvironment.remoteSnapshot, { reportFailure: false });
  const [picture, setPicture] = useState<string | null>();
  useEffect(() => {
    let current = true;
    void capture({ environmentId, input: { threadId: ThreadId.make(threadId), tabId } }).then(
      (result) => {
        if (!current) return;
        setPicture(
          result._tag === "Success" && "screenshot" in result.value
            ? `data:image/jpeg;base64,${result.value.screenshot.data}`
            : null,
        );
      },
      () => {
        if (current) setPicture(null);
      },
    );
    return () => {
      current = false;
    };
  }, [capture, environmentId, tabId, threadId]);

  return (
    <View className="min-h-20 items-center justify-center pb-2">
      {picture ? (
        <Image
          source={{ uri: picture }}
          style={{ width: 176, height: 96 }}
          accessibilityLabel="Current browser tab"
          resizeMode="contain"
        />
      ) : (
        <Text className="text-xs text-foreground-muted">
          {picture === null ? "Tab preview unavailable" : "Loading tab preview…"}
        </Text>
      )}
    </View>
  );
}
