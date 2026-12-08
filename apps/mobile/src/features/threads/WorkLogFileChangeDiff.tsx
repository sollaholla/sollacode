import {
  parseUnifiedDiffLines,
  splitDisplayFilePath,
  type ToolChangeDiffFile,
  type ToolChangeDiffSummary,
} from "@t3tools/shared/toolChangeDiff";
import { useMemo, useState } from "react";
import { Platform, Pressable, ScrollView, type ColorValue, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { triggerDisclosureFeedback } from "./workLogPresentation";

const INITIAL_MOBILE_DIFF_LINES = 30;
const MOBILE_DIFF_STEP_LINES = 80;
const AUTO_COLLAPSE_MOBILE_FILE_THRESHOLD = 4;
const DEFAULT_EXPANDED_MOBILE_FILE_COUNT = 3;

function MobileSingleFileDiff(props: {
  readonly file: ToolChangeDiffFile;
  readonly collapsible: boolean;
  readonly defaultCollapsed: boolean;
  readonly iconSubtleColor: ColorValue;
}) {
  const { file, collapsible, defaultCollapsed, iconSubtleColor } = props;
  const split = useMemo(() => splitDisplayFilePath(file.path), [file.path]);
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const isCollapsed = collapsible && collapsed;
  const isNoChanges =
    file.noChanges === true ||
    (file.additions === 0 &&
      file.deletions === 0 &&
      file.kind !== "delete" &&
      file.patch.trim().length === 0);
  const lines = useMemo(
    () => (!isCollapsed && file.patch.length > 0 ? parseUnifiedDiffLines(file.patch) : []),
    [file.patch, isCollapsed],
  );
  const [windowState, setWindowState] = useState<{
    readonly patch: string;
    readonly visibleCount: number;
  }>(() => ({
    patch: file.patch,
    visibleCount: INITIAL_MOBILE_DIFF_LINES,
  }));
  const visibleCount =
    windowState.patch === file.patch ? windowState.visibleCount : INITIAL_MOBILE_DIFF_LINES;
  const shownLines = lines.slice(0, visibleCount);
  const remaining = Math.max(0, lines.length - shownLines.length);

  const headerContent = (
    <View
      className={cn(
        "flex-row items-center justify-between gap-2 px-2.5 py-1.5",
        !isCollapsed && "border-b border-neutral-300/50 dark:border-white/[0.08]",
      )}
    >
      <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
        {collapsible ? (
          <SymbolView
            name={
              isCollapsed
                ? { ios: "chevron.right", android: "keyboard_arrow_right" }
                : { ios: "chevron.down", android: "keyboard_arrow_down" }
            }
            size={10}
            tintColor={iconSubtleColor}
            type="monochrome"
          />
        ) : null}
        <Text className="min-w-0 flex-1 font-mono text-2xs text-foreground" numberOfLines={1}>
          <Text className="font-t3-medium text-foreground">{split.fileName || file.path}</Text>
          {split.directory ? (
            <Text className="text-foreground-muted opacity-60"> {split.directory}</Text>
          ) : null}
        </Text>
      </View>
      <View className="shrink-0 flex-row items-center gap-1">
        {file.additions > 0 || file.deletions > 0 ? (
          <>
            <Text className="font-mono text-3xs text-emerald-700 dark:text-emerald-400">
              +{file.additions}
            </Text>
            <Text className="font-mono text-3xs text-rose-700 dark:text-rose-400">
              -{file.deletions}
            </Text>
          </>
        ) : isNoChanges ? (
          <Text className="font-mono text-3xs text-foreground-muted opacity-70">
            No line changes
          </Text>
        ) : null}
      </View>
    </View>
  );

  return (
    <View className="overflow-hidden rounded-lg border border-neutral-300/60 bg-black/[0.03] dark:border-white/[0.12] dark:bg-white/[0.03]">
      {collapsible ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            isCollapsed
              ? `Expand ${split.fileName || file.path} diff`
              : `Collapse ${split.fileName || file.path} diff`
          }
          accessibilityState={{ expanded: !isCollapsed }}
          onPress={() => {
            triggerDisclosureFeedback();
            setCollapsed((value) => !value);
          }}
        >
          {headerContent}
        </Pressable>
      ) : (
        headerContent
      )}

      {isCollapsed ? null : isNoChanges ? (
        <View className="px-2.5 py-2">
          <Text className="text-2xs text-foreground-muted">
            No lines added or removed in this edit.
          </Text>
        </View>
      ) : lines.length === 0 ? (
        <View className="px-2.5 py-2">
          <Text className="text-2xs text-foreground-muted">
            {file.truncated
              ? `Diff preview omitted to keep chat responsive (+${file.additions} / -${file.deletions} lines).`
              : "No diff lines available for this edit."}
          </Text>
        </View>
      ) : (
        <>
          {/* Only scroll horizontally here; vertical gestures must flow to the parent
              thread feed instead of getting trapped inside a nested vertical ScrollView. */}
          <ScrollView
            horizontal
            bounces={false}
            directionalLockEnabled
            nestedScrollEnabled={Platform.OS === "android"}
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ flexGrow: 1, paddingVertical: 4 }}
          >
            <View className="grow shrink-0">
              {shownLines.map((line) => (
                <View
                  key={line.key}
                  className={cn(
                    "flex-row px-2 py-px",
                    line.kind === "add" && "bg-emerald-500/12",
                    line.kind === "del" && "bg-rose-500/12",
                    line.kind === "hunk" && "bg-black/[0.04] dark:bg-white/[0.06]",
                  )}
                >
                  {line.kind === "hunk" || line.kind === "meta" ? (
                    <Text
                      selectable
                      className="font-mono text-3xs text-foreground-muted opacity-75"
                    >
                      {line.text}
                    </Text>
                  ) : (
                    <>
                      <Text
                        className={cn(
                          "w-3.5 font-mono text-3xs",
                          line.kind === "add" && "text-emerald-700 dark:text-emerald-400",
                          line.kind === "del" && "text-rose-700 dark:text-rose-400",
                          line.kind === "context" && "text-foreground-muted opacity-40",
                        )}
                      >
                        {line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}
                      </Text>
                      <Text
                        selectable
                        className={cn(
                          "font-mono text-3xs",
                          line.kind === "add" && "text-emerald-950 dark:text-emerald-100",
                          line.kind === "del" && "text-rose-950 dark:text-rose-100",
                          line.kind === "context" && "text-foreground-muted",
                        )}
                      >
                        {line.text}
                      </Text>
                    </>
                  )}
                </View>
              ))}
            </View>
          </ScrollView>
          {remaining > 0 || shownLines.length > INITIAL_MOBILE_DIFF_LINES || file.truncated ? (
            <View className="flex-row flex-wrap items-center justify-between gap-1.5 border-t border-neutral-300/50 px-2.5 py-1.5 dark:border-white/[0.08]">
              <Text className="text-3xs text-foreground-muted opacity-75">
                Showing {shownLines.length} of {lines.length} lines
                {file.truncated
                  ? ` (preview truncated — +${file.additions} / -${file.deletions} total)`
                  : ""}
              </Text>
              <View className="flex-row items-center gap-1.5">
                {shownLines.length > INITIAL_MOBILE_DIFF_LINES ? (
                  <Pressable
                    accessibilityRole="button"
                    hitSlop={{ top: 12, bottom: 12, left: 6, right: 6 }}
                    onPress={() =>
                      setWindowState({
                        patch: file.patch,
                        visibleCount: INITIAL_MOBILE_DIFF_LINES,
                      })
                    }
                    className="rounded border border-neutral-300/70 px-2 py-0.5 dark:border-white/[0.16]"
                  >
                    <Text className="font-t3-medium text-3xs text-foreground-muted">
                      Show fewer
                    </Text>
                  </Pressable>
                ) : null}
                {remaining > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    hitSlop={{ top: 12, bottom: 12, left: 6, right: 6 }}
                    onPress={() =>
                      setWindowState((current) => {
                        const base =
                          current.patch === file.patch
                            ? current.visibleCount
                            : INITIAL_MOBILE_DIFF_LINES;
                        return {
                          patch: file.patch,
                          visibleCount: Math.min(lines.length, base + MOBILE_DIFF_STEP_LINES),
                        };
                      })
                    }
                    className="rounded border border-neutral-300/70 px-2 py-0.5 dark:border-white/[0.16]"
                  >
                    <Text className="font-t3-medium text-3xs text-foreground">
                      Show {Math.min(MOBILE_DIFF_STEP_LINES, remaining)} more
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          ) : null}
        </>
      )}
    </View>
  );
}

/**
 * Renders expanded file-change diffs and failure notices for a work-log entry.
 */
export function MobileWorkEntryFileChangeDiff(props: {
  readonly diff?: ToolChangeDiffSummary;
  readonly changedFiles: ReadonlyArray<string>;
  readonly isFailed: boolean;
  readonly extraDetail: string | null;
  readonly iconSubtleColor: ColorValue;
}) {
  const { diff, changedFiles, isFailed, extraDetail, iconSubtleColor } = props;
  const collapsibleFiles = (diff?.files.length ?? 0) >= AUTO_COLLAPSE_MOBILE_FILE_THRESHOLD;
  return (
    <View className="ml-7 mt-1 gap-1.5 pb-1">
      {isFailed && extraDetail ? (
        <View className="rounded-md border border-rose-500/35 bg-rose-500/10 px-2.5 py-1.5">
          <Text selectable className="font-mono text-3xs text-rose-700 dark:text-rose-300">
            {extraDetail}
          </Text>
        </View>
      ) : null}
      {diff ? (
        diff.files.map((file, index) => (
          <MobileSingleFileDiff
            key={file.path}
            file={file}
            collapsible={collapsibleFiles}
            defaultCollapsed={collapsibleFiles && index >= DEFAULT_EXPANDED_MOBILE_FILE_COUNT}
            iconSubtleColor={iconSubtleColor}
          />
        ))
      ) : (
        <View className="overflow-hidden rounded-lg border border-neutral-300/60 bg-black/[0.03] px-2.5 py-2 dark:border-white/[0.12] dark:bg-white/[0.03]">
          {changedFiles.map((filePath) => {
            const split = splitDisplayFilePath(filePath);
            return (
              <Text
                key={filePath}
                className="mb-1 font-mono text-2xs text-foreground"
                numberOfLines={1}
              >
                <Text className="font-t3-medium text-foreground">{split.fileName || filePath}</Text>
                {split.directory ? (
                  <Text className="text-foreground-muted opacity-60"> {split.directory}</Text>
                ) : null}
              </Text>
            );
          })}
          <Text className="text-2xs text-foreground-muted">
            {isFailed
              ? "No lines were added or removed because this edit failed."
              : "No line changes were recorded for this edit."}
          </Text>
        </View>
      )}
    </View>
  );
}
