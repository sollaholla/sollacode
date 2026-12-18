"use client";

import { useAtomValue } from "@effect/atom-react";
import type {
  ProviderDriverKind,
  ProviderNewModelEntry,
  ProviderNewModelsAlert,
} from "@t3tools/contracts";
import { SparklesIcon } from "lucide-react";
import { useCallback, useEffect, useRef } from "react";

import { useLatestRef } from "../hooks/useLatestRef";
import { useDismissedProviderNewModelKeys } from "../providerNewModelsDismissal";
import { primaryProviderNewModelAlertsAtom } from "../state/server";
import { PROVIDER_ICON_BY_PROVIDER } from "./chat/providerIconUtils";
import {
  filterUndismissedNewModels,
  formatProviderNewModelsToastDescription,
  formatProviderNewModelsToastTitle,
  mergeUndismissedNewModels,
  providerNewModelDismissalKey,
} from "./ProviderNewModelsNotification.logic";
import { stackedThreadToast, toastManager } from "./ui/toast";

type ProviderNewModelsToastId = ReturnType<typeof toastManager.add>;

interface ActiveProviderNewModelsToast {
  readonly toastId: ProviderNewModelsToastId;
  readonly providerDriver: ProviderDriverKind;
  readonly providerName: string;
  readonly models: ReadonlyArray<ProviderNewModelEntry>;
}

function ProviderNewModelToastIcon({ provider }: { readonly provider: ProviderDriverKind }) {
  const ProviderIcon = PROVIDER_ICON_BY_PROVIDER[provider];
  if (!ProviderIcon) {
    return (
      <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
        <SparklesIcon aria-hidden="true" className="size-4 text-primary" />
      </span>
    );
  }
  return (
    <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
      <ProviderIcon aria-hidden="true" className="size-4" />
      <span className="absolute -right-1 -bottom-1 inline-flex size-3 items-center justify-center rounded-full bg-popover">
        <SparklesIcon aria-hidden="true" className="size-2.5 text-primary" />
      </span>
    </span>
  );
}

/**
 * Listens for newly discovered provider model alerts pushed over the server
 * config stream and displays a persistent toast (`timeout: 0`) per provider
 * until the user explicitly dismisses it.
 */
export function ProviderNewModelsNotificationHost() {
  const providerNewModelAlerts = useAtomValue(primaryProviderNewModelAlertsAtom);
  const { dismissedNewModelKeys, dismissNewModelKeys } = useDismissedProviderNewModelKeys();
  const dismissedKeysRef = useLatestRef(dismissedNewModelKeys);

  const processedAlertIdsRef = useRef<Set<string>>(new Set());
  const activeByProviderRef = useRef<Map<ProviderDriverKind, ActiveProviderNewModelsToast>>(
    new Map(),
  );

  const dismissProviderToast = useCallback(
    (providerDriver: ProviderDriverKind, models: ReadonlyArray<ProviderNewModelEntry>) => {
      const current = activeByProviderRef.current.get(providerDriver);
      const allModels = current ? [...current.models, ...models] : models;
      const keys = allModels.map((model) =>
        providerNewModelDismissalKey(providerDriver, model.slug),
      );
      activeByProviderRef.current.delete(providerDriver);
      if (current) {
        toastManager.close(current.toastId);
      }
      dismissNewModelKeys(keys);
    },
    [dismissNewModelKeys],
  );

  const showOrUpdateAlert = useCallback(
    (alert: ProviderNewModelsAlert) => {
      const undismissed = filterUndismissedNewModels(alert, dismissedKeysRef.current);
      if (undismissed.length === 0) {
        return;
      }

      const existing = activeByProviderRef.current.get(alert.providerDriver);
      const mergedModels = existing
        ? mergeUndismissedNewModels(
            existing.models,
            undismissed,
            alert.providerDriver,
            dismissedKeysRef.current,
          )
        : undismissed;
      if (mergedModels.length === 0) {
        return;
      }

      const title = formatProviderNewModelsToastTitle(alert.providerName, mergedModels);
      const description = formatProviderNewModelsToastDescription(mergedModels);
      const onDismiss = () => dismissProviderToast(alert.providerDriver, mergedModels);
      const toastOptions = stackedThreadToast({
        type: "info",
        title,
        description,
        timeout: 0,
        actionProps: {
          children: "Dismiss",
          onClick: onDismiss,
        },
        actionVariant: "outline",
        data: {
          hideCopyButton: true,
          leadingIcon: <ProviderNewModelToastIcon provider={alert.providerDriver} />,
          onClose: onDismiss,
        },
      });

      if (existing) {
        toastManager.update(existing.toastId, toastOptions);
        activeByProviderRef.current.set(alert.providerDriver, {
          toastId: existing.toastId,
          providerDriver: alert.providerDriver,
          providerName: alert.providerName,
          models: mergedModels,
        });
        return;
      }

      const toastId = toastManager.add(toastOptions);
      activeByProviderRef.current.set(alert.providerDriver, {
        toastId,
        providerDriver: alert.providerDriver,
        providerName: alert.providerName,
        models: mergedModels,
      });
    },
    [dismissProviderToast],
  );

  useEffect(() => {
    for (const alert of providerNewModelAlerts) {
      if (processedAlertIdsRef.current.has(alert.id)) {
        continue;
      }
      processedAlertIdsRef.current.add(alert.id);
      showOrUpdateAlert(alert);
    }
  }, [providerNewModelAlerts, showOrUpdateAlert]);

  useEffect(() => {
    // If another tab dismissed some or all models for an open toast, sync immediately.
    for (const [driver, active] of activeByProviderRef.current.entries()) {
      const remaining = active.models.filter(
        (model) => !dismissedNewModelKeys.has(providerNewModelDismissalKey(driver, model.slug)),
      );
      if (remaining.length === 0) {
        activeByProviderRef.current.delete(driver);
        toastManager.close(active.toastId);
      } else if (remaining.length !== active.models.length) {
        const title = formatProviderNewModelsToastTitle(active.providerName, remaining);
        const description = formatProviderNewModelsToastDescription(remaining);
        const onDismiss = () => dismissProviderToast(driver, remaining);
        toastManager.update(
          active.toastId,
          stackedThreadToast({
            type: "info",
            title,
            description,
            timeout: 0,
            actionProps: {
              children: "Dismiss",
              onClick: onDismiss,
            },
            actionVariant: "outline",
            data: {
              hideCopyButton: true,
              leadingIcon: <ProviderNewModelToastIcon provider={driver} />,
              onClose: onDismiss,
            },
          }),
        );
        activeByProviderRef.current.set(driver, {
          ...active,
          models: remaining,
        });
      }
    }
  }, [dismissedNewModelKeys, dismissProviderToast]);

  useEffect(() => {
    const activeMap = activeByProviderRef.current;
    return () => {
      for (const active of activeMap.values()) {
        toastManager.close(active.toastId);
      }
      activeMap.clear();
    };
  }, []);

  return null;
}
