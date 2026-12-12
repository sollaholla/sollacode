import { useCallback, useEffect, useState } from "react";
import { Modal, Pressable, ScrollView, View } from "react-native";

import { useThemeColor } from "../lib/useThemeColor";
import { cn } from "../lib/cn";
import { AppText } from "./AppText";
import { defaultConfirmDialogController, type ConfirmDialogRequest } from "./confirmDialogState";

export type { ConfirmDialogRequest };

/**
 * Imperative confirm dialog, Alert.alert-shaped. Native iOS alerts already
 * match the app (and support per-button destructive red), so this is for
 * Android, where the native dialog can only theme all confirm buttons at
 * once. Requires ConfirmDialogHost to be mounted at the app root; if called
 * while unmounted, invokes `onCancel` immediately so callers never hang.
 */
export function showConfirmDialog(request: ConfirmDialogRequest): void {
  defaultConfirmDialogController.show(request);
}

/**
 * Android-style alert dialog matching the native one themed by
 * withAndroidModernAlertDialog — left-aligned text, right-aligned text
 * buttons — with what the native theme can't do: a per-dialog destructive
 * button color and a dimmer message than the title.
 */
export function ConfirmDialogHost() {
  const [request, setRequest] = useState<ConfirmDialogRequest | null>(null);
  const pressedOverlay = useThemeColor("--color-subtle");

  useEffect(() => defaultConfirmDialogController.register(setRequest), []);

  const handleCancel = useCallback(() => {
    defaultConfirmDialogController.cancel();
  }, []);

  const handleConfirm = useCallback(() => {
    defaultConfirmDialogController.confirm();
  }, []);

  return (
    <Modal
      visible={request !== null}
      transparent
      animationType="fade"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={handleCancel}
    >
      {request === null ? null : (
        <View
          accessibilityViewIsModal
          className="flex-1 items-center justify-center bg-backdrop px-8"
        >
          <ScrollView
            className="max-h-[85%] w-full grow-0 rounded-[24px] bg-card"
            contentContainerClassName="px-6 pb-4 pt-5"
          >
            <AppText accessibilityRole="header" className="text-lg font-t3-medium">
              {request.title}
            </AppText>
            {request.message === undefined ? null : (
              <AppText className="mt-2 text-sm text-foreground-secondary">
                {request.message}
              </AppText>
            )}
            <View className="mt-5 flex-row flex-wrap justify-end gap-1">
              <View className="max-w-full overflow-hidden rounded-full">
                <Pressable
                  accessibilityRole="button"
                  className="min-h-12 min-w-12 items-center justify-center px-4"
                  android_ripple={{ color: pressedOverlay }}
                  onPress={handleCancel}
                >
                  <AppText className="text-base font-t3-medium">
                    {request.cancelText ?? "Cancel"}
                  </AppText>
                </Pressable>
              </View>
              <View className="max-w-full overflow-hidden rounded-full">
                <Pressable
                  accessibilityRole="button"
                  className="min-h-12 min-w-12 items-center justify-center px-4"
                  android_ripple={{ color: pressedOverlay }}
                  onPress={handleConfirm}
                >
                  <AppText
                    className={cn(
                      "text-base font-t3-medium",
                      request.destructive && "text-danger-foreground",
                    )}
                  >
                    {request.confirmText}
                  </AppText>
                </Pressable>
              </View>
            </View>
          </ScrollView>
        </View>
      )}
    </Modal>
  );
}
