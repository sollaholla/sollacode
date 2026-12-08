import { useEffect, useMemo, useRef, useState } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  type TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  NO_SLOP_ROLE_SUGGESTIONS,
  noSlopRequestMessage,
  normalizeNoSlopTarget,
  parseNoSlopFields,
  toggleNoSlopRoleField,
} from "@t3tools/shared/noSlop";
import { AppText as Text, AppTextInput } from "../../components/AppText";

type NoSlopTargetMode = "context" | "specific";

export interface NoSlopModalProps {
  readonly visible: boolean;
  readonly initialRole?: string;
  readonly disabledReason?: string | null;
  readonly onClose: () => void;
  readonly onSubmit: (prompt: string) => void;
}

export function NoSlopModal(props: NoSlopModalProps) {
  const { visible, initialRole = "", disabledReason = null, onClose, onSubmit } = props;
  const insets = useSafeAreaInsets();
  const roleInputRef = useRef<TextInput>(null);
  const targetInputRef = useRef<TextInput>(null);
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [role, setRole] = useState(initialRole);
  const [targetMode, setTargetMode] = useState<NoSlopTargetMode>("context");
  const [customTarget, setCustomTarget] = useState("");
  const [showPreview, setShowPreview] = useState(false);

  useEffect(() => {
    if (!visible) return;
    setRole(initialRole);
    setTargetMode("context");
    setCustomTarget("");
    setShowPreview(false);
  }, [visible, initialRole]);

  useEffect(() => {
    return () => {
      if (focusTimerRef.current !== null) {
        clearTimeout(focusTimerRef.current);
        focusTimerRef.current = null;
      }
    };
  }, []);

  const parsedFields = useMemo(() => parseNoSlopFields(role), [role]);
  const selectedFieldKeys = useMemo(
    () => new Set(parsedFields.map((field) => field.toLowerCase())),
    [parsedFields],
  );
  const normalizedTarget = targetMode === "specific" ? normalizeNoSlopTarget(customTarget) : "";
  const effectiveTarget = targetMode === "specific" ? normalizedTarget : undefined;
  const promptPreview = useMemo(
    () =>
      noSlopRequestMessage({
        role,
        target: effectiveTarget,
      }),
    [role, effectiveTarget],
  );

  const missingRole = parsedFields.length === 0;
  const missingSpecificTarget = targetMode === "specific" && normalizedTarget.length === 0;
  const canSubmit = !missingRole && !missingSpecificTarget && !disabledReason;

  const scheduleTargetFocus = () => {
    if (focusTimerRef.current !== null) {
      clearTimeout(focusTimerRef.current);
    }
    focusTimerRef.current = setTimeout(() => {
      focusTimerRef.current = null;
      targetInputRef.current?.focus();
    }, 60);
  };

  const handleSubmit = () => {
    if (!canSubmit) return;
    onSubmit(promptPreview);
    onClose();
  };

  const handleRoleSubmitEditing = () => {
    if (targetMode === "specific" && missingSpecificTarget) {
      targetInputRef.current?.focus();
      return;
    }
    handleSubmit();
  };

  const topPadding = Platform.OS === "ios" ? 24 : Math.max(insets.top + 12, 24);
  const bottomPadding = Math.max(insets.bottom + 24, 36);

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        className="flex-1 bg-sheet"
      >
        <View className="flex-1 px-5" style={{ paddingTop: topPadding }}>
          <View className="mb-3 flex-row items-center justify-between">
            <Text className="text-xl font-t3-bold text-foreground">No-slop audit</Text>
            <Pressable
              accessibilityRole="button"
              onPress={onClose}
              className="rounded-lg px-3 py-2"
            >
              <Text className="text-sm font-t3-medium text-foreground-muted">Cancel</Text>
            </Pressable>
          </View>

          <ScrollView
            className="flex-1"
            contentContainerClassName="gap-5"
            contentContainerStyle={{ paddingBottom: bottomPadding }}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            <Text className="text-sm text-foreground-muted">
              Launch a fresh perfectionist reviewer sub-agent to audit and iterate until grade A.
            </Text>

            <View className="gap-2.5">
              <View className="flex-row items-baseline justify-between">
                <Text className="text-sm font-t3-medium text-foreground">Reviewer role</Text>
                <Text className="text-xs text-foreground-muted">Comma-separated</Text>
              </View>
              <AppTextInput
                ref={roleInputRef}
                accessibilityLabel="Reviewer role"
                placeholder="e.g., UI/UX design, programming"
                value={role}
                onChangeText={setRole}
                returnKeyType={targetMode === "specific" && missingSpecificTarget ? "next" : "done"}
                onSubmitEditing={handleRoleSubmitEditing}
                className="min-h-12 rounded-xl px-3.5 py-3 text-base"
              />
              <View className="flex-row flex-wrap gap-x-2 gap-y-4">
                {NO_SLOP_ROLE_SUGGESTIONS.map((suggestion) => {
                  const selected = selectedFieldKeys.has(suggestion.toLowerCase());
                  return (
                    <Pressable
                      key={suggestion}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
                      onPress={() =>
                        setRole((current) => toggleNoSlopRoleField(current, suggestion))
                      }
                      className={
                        selected
                          ? "rounded-lg border border-foreground/30 bg-subtle-strong px-2.5 py-1.5"
                          : "rounded-lg border border-border bg-transparent px-2.5 py-1.5"
                      }
                    >
                      <Text
                        className={
                          selected
                            ? "text-xs font-t3-bold text-foreground"
                            : "text-xs font-t3-medium text-foreground-muted"
                        }
                      >
                        {suggestion}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View className="gap-2.5">
              <Text className="text-sm font-t3-medium text-foreground">Review target</Text>
              <View className="flex-row gap-1.5 rounded-xl border border-border bg-subtle p-1">
                <Pressable
                  accessibilityRole="radio"
                  accessibilityState={{ checked: targetMode === "context" }}
                  onPress={() => setTargetMode("context")}
                  className={
                    targetMode === "context"
                      ? "flex-1 items-center rounded-lg border border-border bg-card px-3 py-2"
                      : "flex-1 items-center rounded-lg px-3 py-2"
                  }
                >
                  <Text
                    className={
                      targetMode === "context"
                        ? "text-xs font-t3-bold text-foreground"
                        : "text-xs font-t3-medium text-foreground-muted"
                    }
                  >
                    Use context clues
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="radio"
                  accessibilityState={{ checked: targetMode === "specific" }}
                  onPress={() => {
                    setTargetMode("specific");
                    scheduleTargetFocus();
                  }}
                  className={
                    targetMode === "specific"
                      ? "flex-1 items-center rounded-lg border border-border bg-card px-3 py-2"
                      : "flex-1 items-center rounded-lg px-3 py-2"
                  }
                >
                  <Text
                    className={
                      targetMode === "specific"
                        ? "text-xs font-t3-bold text-foreground"
                        : "text-xs font-t3-medium text-foreground-muted"
                    }
                  >
                    Specific target
                  </Text>
                </Pressable>
              </View>

              {targetMode === "context" ? (
                <View className="rounded-xl border border-border bg-subtle px-3.5 py-3">
                  <Text className="text-xs leading-5 text-foreground-muted">
                    Uses conversation context clues and recent work in this thread to determine what
                    to audit.
                  </Text>
                </View>
              ) : (
                <View className="gap-1.5">
                  <AppTextInput
                    ref={targetInputRef}
                    accessibilityLabel="Specific review target"
                    placeholder="Describe what to review — e.g., pairing modal, a file, or recent UI changes"
                    multiline
                    textAlignVertical="top"
                    value={customTarget}
                    onChangeText={setCustomTarget}
                    className="min-h-[88px] rounded-xl px-3.5 py-3 text-base"
                  />
                  {missingSpecificTarget ? (
                    <Text className="text-xs text-foreground-muted">
                      Specify a target or switch back to Use context clues.
                    </Text>
                  ) : null}
                </View>
              )}
            </View>

            <View className="gap-2 border-t border-border pt-3">
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: showPreview }}
                onPress={() => setShowPreview((current) => !current)}
                className="min-h-11 justify-center py-2"
              >
                <Text className="text-xs font-t3-medium text-foreground-muted">
                  {showPreview ? "▾ Hide prompt preview" : "▸ Preview prompt"}
                </Text>
              </Pressable>
              {showPreview ? (
                <View className="rounded-xl border border-border bg-subtle p-3">
                  <Text className="text-xs leading-5 text-foreground-muted">{promptPreview}</Text>
                </View>
              ) : null}
            </View>

            {disabledReason ? (
              <View className="rounded-xl border border-danger-border bg-danger px-3 py-2.5">
                <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
                  {disabledReason}
                </Text>
              </View>
            ) : null}

            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: !canSubmit }}
              disabled={!canSubmit}
              onPress={handleSubmit}
              className={
                canSubmit
                  ? "items-center rounded-xl bg-primary px-4 py-3.5"
                  : "items-center rounded-xl bg-subtle-strong px-4 py-3.5 opacity-50"
              }
            >
              <Text
                className={
                  canSubmit
                    ? "text-sm font-t3-bold text-primary-foreground"
                    : "text-sm font-t3-bold text-foreground-muted"
                }
              >
                Start audit
              </Text>
            </Pressable>
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
