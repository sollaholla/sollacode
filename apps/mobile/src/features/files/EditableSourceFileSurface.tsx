import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, TextInput as NativeTextInput, View } from "react-native";
import { KeyboardAvoidingView, useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { useThemeColor } from "../../lib/useThemeColor";
import { REVIEW_MONO_FONT_FAMILY } from "../review/reviewDiffRendering";
import { useAppearanceCodeSurface } from "../settings/appearance/useAppearanceCodeSurface";
import {
  clampMobileSelection,
  computeCursorLine,
  countTextLines,
  EMPTY_MOBILE_UNDO_STATE,
  insertSnippetAtSelection,
  MOBILE_CODE_QUICK_SNIPPETS,
  type MobileTextSelection,
  type MobileUndoState,
  pushMobileUndoSnapshot,
  stepMobileRedo,
  stepMobileUndo,
} from "./editableSourceHelpers";

export interface EditableSourceFileSurfaceProps {
  readonly value: string;
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly errorMessage: string | null;
  readonly onChangeText: (nextText: string) => void;
}

export function EditableSourceFileSurface({
  value,
  dirty,
  saving,
  errorMessage,
  onChangeText,
}: EditableSourceFileSurfaceProps) {
  const safeAreaInsets = useSafeAreaInsets();
  const isKeyboardVisible = useKeyboardState((state) => state.isVisible);
  const { codeSurface } = useAppearanceCodeSurface();
  const foregroundColor = String(useThemeColor("--color-foreground"));
  const mutedColor = String(useThemeColor("--color-foreground-muted"));
  const inputRef = useRef<NativeTextInput>(null);
  const selectionRef = useRef<MobileTextSelection>({ start: 0, end: 0 });
  const lastUndoPushMsRef = useRef(0);
  // Keep TextInput selection uncontrolled during normal typing to avoid iOS/Android
  // caret jumping; only apply a clamped one-shot selection after snippet/undo/redo.
  const [pendingSelection, setPendingSelection] = useState<MobileTextSelection | null>(null);
  const [cursorLine, setCursorLine] = useState(1);
  const [undoState, setUndoState] = useState<MobileUndoState>(EMPTY_MOBILE_UNDO_STATE);

  useEffect(() => {
    if (pendingSelection === null) return;
    const frame = requestAnimationFrame(() => setPendingSelection(null));
    return () => cancelAnimationFrame(frame);
  }, [pendingSelection]);

  const totalLines = useMemo(() => countTextLines(value), [value]);

  const handleEdit = useCallback(
    (nextText: string) => {
      const nowMs = Date.now();
      setUndoState((curr) => {
        const result = pushMobileUndoSnapshot(curr, value, {
          nowMs,
          lastPushMs: lastUndoPushMsRef.current,
        });
        if (result.pushed) {
          lastUndoPushMsRef.current = nowMs;
        }
        return result.state;
      });
      onChangeText(nextText);
    },
    [onChangeText, value],
  );

  const handleUndo = useCallback(() => {
    const stepped = stepMobileUndo(undoState, value);
    if (!stepped) return;
    lastUndoPushMsRef.current = 0;
    setUndoState(stepped.state);
    const clamped = clampMobileSelection(stepped.text, selectionRef.current);
    selectionRef.current = clamped;
    setCursorLine(computeCursorLine(stepped.text, clamped.start));
    setPendingSelection(clamped);
    onChangeText(stepped.text);
  }, [onChangeText, undoState, value]);

  const handleRedo = useCallback(() => {
    const stepped = stepMobileRedo(undoState, value);
    if (!stepped) return;
    lastUndoPushMsRef.current = 0;
    setUndoState(stepped.state);
    const clamped = clampMobileSelection(stepped.text, selectionRef.current);
    selectionRef.current = clamped;
    setCursorLine(computeCursorLine(stepped.text, clamped.start));
    setPendingSelection(clamped);
    onChangeText(stepped.text);
  }, [onChangeText, undoState, value]);

  const handleInsertSnippet = useCallback(
    (snippet: string) => {
      const applied = insertSnippetAtSelection(value, selectionRef.current, snippet);
      setUndoState((curr) => {
        const result = pushMobileUndoSnapshot(curr, value, { force: true });
        if (result.pushed) {
          lastUndoPushMsRef.current = Date.now();
        }
        return result.state;
      });
      selectionRef.current = applied.selection;
      setCursorLine(computeCursorLine(applied.text, applied.selection.start));
      setPendingSelection(applied.selection);
      onChangeText(applied.text);
      inputRef.current?.focus();
    },
    [onChangeText, value],
  );

  return (
    <KeyboardAvoidingView automaticOffset behavior="padding" className="flex-1 bg-sheet">
      {/* Compact edit status bar */}
      <View className="flex-row items-center justify-between border-b border-border bg-card px-3.5 py-2">
        <View className="flex-row items-center gap-2">
          <View
            className={
              dirty ? "h-2 w-2 rounded-full bg-amber-500" : "h-2 w-2 rounded-full bg-emerald-500"
            }
          />
          <Text className="text-xs font-t3-medium text-foreground">
            {saving ? "Saving…" : dirty ? "Unsaved changes" : "Editing"}
          </Text>
        </View>
        <Text
          className="text-xs text-foreground-muted"
          style={{ fontFamily: REVIEW_MONO_FONT_FAMILY }}
        >
          Ln {cursorLine} / {totalLines}
        </Text>
      </View>

      {errorMessage ? (
        <View className="border-b border-red-300 bg-red-50 px-3.5 py-2 dark:border-red-900/60 dark:bg-red-950/40">
          <Text className="text-xs text-red-700 dark:text-red-300">{errorMessage}</Text>
        </View>
      ) : null}

      {/* Portrait monospace code input */}
      <View className="flex-1">
        <NativeTextInput
          ref={inputRef}
          testID="mobile-source-editor-input"
          value={value}
          onChangeText={handleEdit}
          {...(pendingSelection ? { selection: pendingSelection } : {})}
          onSelectionChange={(event) => {
            const nextSel = event.nativeEvent.selection;
            selectionRef.current = nextSel;
            setCursorLine(computeCursorLine(value, nextSel.start));
          }}
          multiline
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="off"
          spellCheck={false}
          textContentType="none"
          textAlignVertical="top"
          scrollEnabled
          editable={!saving}
          placeholder="Start editing…"
          placeholderTextColor={mutedColor}
          style={{
            flex: 1,
            color: foregroundColor,
            fontFamily: REVIEW_MONO_FONT_FAMILY,
            fontSize: Math.max(13, codeSurface.fontSize),
            lineHeight: Math.max(20, codeSurface.rowHeight),
            paddingHorizontal: 14,
            paddingTop: 12,
            paddingBottom: 28,
          }}
        />
      </View>

      {/* Touch quick-code accessory strip pinned cleanly above keyboard or safe area */}
      <View
        className="flex-row items-center border-t border-border bg-card px-2 pt-1.5"
        style={{ paddingBottom: isKeyboardVisible ? 6 : Math.max(8, safeAreaInsets.bottom) }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Undo edit"
          hitSlop={6}
          disabled={undoState.undoStack.length === 0 || saving}
          onPress={handleUndo}
          className="mr-1 h-9 w-9 items-center justify-center rounded-lg border border-border bg-sheet"
          style={{ opacity: undoState.undoStack.length === 0 || saving ? 0.4 : 1 }}
        >
          <SymbolView
            name="arrow.uturn.backward"
            size={15}
            tintColor={foregroundColor}
            type="monochrome"
          />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Redo edit"
          hitSlop={6}
          disabled={undoState.redoStack.length === 0 || saving}
          onPress={handleRedo}
          className="mr-2 h-9 px-2.5 items-center justify-center rounded-lg border border-border bg-sheet"
          style={{ opacity: undoState.redoStack.length === 0 || saving ? 0.4 : 1 }}
        >
          <Text className="text-xs font-t3-medium text-foreground">Redo</Text>
        </Pressable>

        <ScrollView
          horizontal
          keyboardShouldPersistTaps="always"
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: 6, paddingRight: 8 }}
        >
          {MOBILE_CODE_QUICK_SNIPPETS.map((item) => (
            <Pressable
              key={item.label}
              accessibilityRole="button"
              accessibilityLabel={item.accessibilityLabel}
              hitSlop={4}
              disabled={saving}
              onPress={() => handleInsertSnippet(item.insert)}
              className="h-9 min-w-9 items-center justify-center rounded-lg border border-border bg-sheet px-2.5"
            >
              <Text
                className="text-xs font-t3-medium text-foreground"
                style={{ fontFamily: REVIEW_MONO_FONT_FAMILY }}
              >
                {item.label}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
      </View>
    </KeyboardAvoidingView>
  );
}
