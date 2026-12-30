import {
  sameVibeTicketModelSelection,
  resolveVibeTicketRoleModels,
} from "@t3tools/client-runtime/state/vibe-item-models";
import {
  describeVibeSwitchDraft,
  isVibeUsagePaused,
  VIBE_BOARD_ROLE_MODEL_FIELD,
  vibePausedOnSameAccount,
  vibePausedSelection,
  type VibeUsagePausedItem,
} from "@t3tools/client-runtime/state/vibe-model-switch";
import type { ModelSelection, ServerProvider, VibeItem, VibeItemId } from "@t3tools/contracts";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import { VIBE_MODEL_ROLE_LABELS } from "@t3tools/shared/vibe";
import { TriangleAlertIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { NO_PROVIDER_MODEL_SELECTION } from "../../providerInstances";
import { useProviderUsageStore } from "../../providerUsageStore";
import { useAtomCommand } from "../../state/use-atom-command";
import { vibeEnvironment } from "../../state/vibe";
import { ModelChoiceFields } from "../chat/ModelChoiceFields";
import { deriveProviderUsageSummaries, providerUsageName } from "../chat/ProviderUsageBar";
import {
  stageThreadPauseEffort,
  stageThreadPauseModel,
  stageThreadPauseProvider,
} from "../chat/threadPauseChoices";
import { RedactedInlineText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { usePendingActionGuard } from "./usePendingActionGuard";
import { vibeCommandFailure } from "./useVibeBulkSelect";
import {
  runVibeBulk,
  ticketCount,
  vibeBulkDoneLabel,
  vibeBulkProgressLabel,
  type VibeBulkFailure,
} from "./vibeBulkSelection";
import { VIBE_FIELD_HELPER_CLASS, VIBE_FIELD_LABEL_CLASS } from "./vibeFieldStyles";
import { formatTicketCompactModel, type VibeItemRoleModelConfig } from "./VibeItemRoleModelChip";
import { VibeSharedProvider, vibeSharedRoute } from "./VibeSharedProvider";
import { VibeTicketFailures, VibeTicketTitles } from "./VibeTicketLists";

const accountName = (provider: ServerProvider) =>
  redactSensitiveTextInline(providerUsageName(provider));

/**
 * The account, model and effort being picked for tickets that ran out of usage. It starts from
 * what the first one stopped on, and nothing is ready to send until the person picks something.
 */
export function useVibeSwitchDraft(
  config: VibeItemRoleModelConfig,
  items: ReadonlyArray<VibeUsagePausedItem>,
) {
  const { boardDefaults, environmentId, envProviders, projectDefaultSelection } = config;
  const pausedOn = (item: VibeUsagePausedItem) =>
    vibePausedSelection({ item, boardDefaults, projectDefault: projectDefaultSelection });
  // Settled when the dialog opens, so the pickers do not jump while tickets go on.
  const [start] = useState(() => (items[0] && pausedOn(items[0])) ?? NO_PROVIDER_MODEL_SELECTION);
  const [picked, pick] = useState<ModelSelection | null>(null);
  const selection = picked ?? start;
  const usageByAccountKey = useProviderUsageStore((store) => store.byAccountKey);
  const view = useMemo(() => {
    const nowMs = Date.now();
    return describeVibeSwitchDraft({
      providers: envProviders,
      summaries: deriveProviderUsageSummaries(
        envProviders,
        [],
        usageByAccountKey,
        nowMs,
        environmentId,
      ),
      labelOf: accountName,
      nowMs,
      items,
      start,
      draft: selection,
    });
  }, [envProviders, environmentId, items, selection, start, usageByAccountKey]);
  const shared = config.environmentSettings.chatMode === "shared-backend";
  return {
    config,
    selection,
    view,
    pick,
    shared,
    /** Known to be out of usage. Shared Backend finds an account with usage by itself. */
    spent: !shared && view.spent,
    /** Something was picked, and it changes what at least one of the tickets runs on. */
    ready:
      picked !== null &&
      items.some((item) => !sameVibeTicketModelSelection(pausedOn(item), picked)),
    /** The choice in words, such as "Claude 2 · Opus (High)". */
    label: shared
      ? (vibeSharedRoute(config.environmentSettings, envProviders, selection)?.title ??
        "another provider")
      : formatTicketCompactModel(selection, config.instanceEntries, { includeInstance: true }),
  };
}

export type VibeSwitchDraft = ReturnType<typeof useVibeSwitchDraft>;

export function VibeSwitchModelFields({
  draft,
  disabled,
}: {
  readonly draft: VibeSwitchDraft;
  readonly disabled: boolean;
}) {
  const { config, selection, view, pick } = draft;
  const provider = config.envProviders.find((entry) => entry.instanceId === selection.instanceId);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {draft.shared ? (
        <VibeSharedProvider
          settings={config.environmentSettings}
          providers={config.envProviders}
          assigned={selection}
          label="New"
          disabled={disabled}
          onSelect={pick}
        />
      ) : (
        <ModelChoiceFields
          label="Switch to"
          menuSide="bottom"
          showUnknownUsage
          draft={view}
          disabled={disabled}
          onStageProvider={(instanceId) => {
            const next = config.envProviders.find((entry) => entry.instanceId === instanceId);
            if (next) pick(stageThreadPauseProvider(selection, next));
          }}
          onStageModel={(model) => {
            if (provider) pick(stageThreadPauseModel(selection, provider, model));
          }}
          onStageEffort={(effort) => pick(stageThreadPauseEffort(selection, provider, effort))}
        />
      )}
      <p role="status" className="min-h-4 text-caption leading-snug">
        {draft.spent ? (
          <span className="flex items-start gap-1.5 text-amber-800 dark:text-amber-300">
            <TriangleAlertIcon className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
            {draft.ready
              ? "This model is out of usage on this account, so work on it would stop again."
              : "This is what ran out of usage. Pick another account or model."}
          </span>
        ) : null}
      </p>
    </div>
  );
}

/** Applies the choice. It asks for a second look when the choice is known to be out of usage. */
export function VibeSwitchModelButton({
  draft,
  label,
  disabled,
  pending,
  onClick,
}: {
  readonly draft: VibeSwitchDraft;
  readonly label: string;
  readonly disabled: boolean;
  readonly pending?: string | null;
  readonly onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant={draft.ready && draft.spent ? "outline" : "default"}
      disabled={disabled || !draft.ready}
      onClick={onClick}
    >
      {pending ? <Spinner className="size-3.5" aria-hidden="true" /> : null}
      <span className="tabular-nums">
        {pending ?? (draft.ready && draft.spent ? `${label} anyway` : label)}
      </span>
    </Button>
  );
}

type SwitchScope = "ticket" | "account" | "board";

function ScopeOption({
  value,
  disabled = false,
  label,
  helper,
}: {
  readonly value: SwitchScope;
  readonly disabled?: boolean;
  readonly label: string;
  readonly helper?: ReactNode;
}) {
  return (
    <label className="flex w-fit max-w-full items-start gap-2 py-0.5 text-xs text-foreground has-disabled:text-muted-foreground">
      <Radio value={value} disabled={disabled} />
      <span className="flex min-w-0 flex-col gap-0.5 wrap-anywhere">
        {label}
        {helper ? <span className={VIBE_FIELD_HELPER_CLASS}>{helper}</span> : null}
      </span>
    </label>
  );
}

/**
 * Puts the role that ran out of usage on another account or model, which lets the ticket go on.
 * The same choice can go to every ticket that stopped on that account, or to the board's setting.
 */
export function VibeSwitchModelDialog({
  item: opened,
  items,
  config,
  finalFocus,
  onClose,
}: {
  readonly item: VibeUsagePausedItem;
  /** Every ticket on the board, also those a filter hides. */
  readonly items: ReadonlyArray<VibeItem>;
  readonly config: VibeItemRoleModelConfig;
  readonly finalFocus: () => HTMLElement | null;
  readonly onClose: () => void;
}) {
  const switchPausedModel = useAtomCommand(vibeEnvironment.switchPausedModel, {
    reportFailure: false,
  });
  const updateBoard = useAtomCommand(vibeEnvironment.updateBoard, { reportFailure: false });
  const guard = usePendingActionGuard();
  const [scope, setScope] = useState<SwitchScope>("ticket");
  const [settled, setSettled] = useState(0);
  const [failures, setFailures] = useState<ReadonlyArray<VibeBulkFailure>>([]);
  const [boardError, setBoardError] = useState<string | null>(null);
  /** The tickets a first try left behind; the next try is for those. */
  const [leftOver, setLeftOver] = useState<ReadonlySet<VibeItemId> | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const paused = useMemo(() => items.filter(isVibeUsagePaused), [items]);
  const item = paused.find((entry) => entry.itemId === opened.itemId) ?? opened;
  const { role, instanceId } = item.usagePause;
  const roleLabel = VIBE_MODEL_ROLE_LABELS[role];
  const onAccount = useMemo(() => vibePausedOnSameAccount(items, item), [item, items]);
  const targets = useMemo(
    () =>
      leftOver !== null
        ? paused.filter((entry) => leftOver.has(entry.itemId))
        : scope === "account"
          ? onAccount
          : paused.filter((entry) => entry.itemId === item.itemId),
    [item.itemId, leftOver, onAccount, paused, scope],
  );
  const draft = useVibeSwitchDraft(config, targets.length > 0 ? targets : [item]);
  const pending = guard.hasAnyPending;
  const toBoard = scope === "board" && leftOver === null;
  // Once a switch ran, its count stays: the tickets that went on leave the board's list one by one.
  const [total, setTotal] = useState(0);

  const pausedOn = config.envProviders.find((entry) => entry.instanceId === instanceId);
  const accountLabel = pausedOn ? accountName(pausedOn) : "that account";
  const ownModel =
    resolveVibeTicketRoleModels({
      item,
      boardDefaults: config.boardDefaults,
      projectDefault: config.projectDefaultSelection,
    }).roles.find((state) => state.role === role)?.isOverridden === true;

  const switchBoard = async () => {
    setBoardError(null);
    const error = vibeCommandFailure(
      await updateBoard({
        environmentId: config.environmentId,
        input: {
          projectId: item.projectId,
          [VIBE_BOARD_ROLE_MODEL_FIELD[role]]: draft.selection,
        },
      }),
      "Could not change the board's setting. Check your connection and try again.",
    );
    if (error !== null) {
      if (mounted.current) return setBoardError(error);
      toastManager.add({
        type: "error",
        title: "The board's setting was not changed",
        description: redactSensitiveTextInline(error),
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: `The board's ${roleLabel} is now ${draft.label}`,
      description: "Tickets without their own go on as slots allow.",
    });
    if (mounted.current) onClose();
  };

  const switchTickets = async () => {
    const { label, selection } = draft;
    setFailures([]);
    setSettled(0);
    setTotal(targets.length);
    const failed = (
      await runVibeBulk({
        items: targets,
        concurrency: 1,
        lastFirst: true,
        run: async (target) =>
          vibeCommandFailure(
            await switchPausedModel({
              environmentId: config.environmentId,
              input: {
                itemId: target.itemId,
                attentionAt: target.attention.at,
                modelSelection: selection,
              },
            }),
            "Could not switch it. Check your connection and try again.",
          ),
        onSettled: setSettled,
      })
    ).map(({ item: target, message }) => ({
      itemId: target.itemId,
      title: target.title,
      message,
    }));
    const done = targets.length - failed.length;
    const doneLabel = vibeBulkDoneLabel(
      { kind: "switch-model", modelSelection: selection, label },
      done,
    );
    if (failed.length === 0) {
      toastManager.add({
        type: "success",
        title: doneLabel,
        description: `${done === 1 ? "It goes" : "They go"} on as slots allow.`,
      });
      if (mounted.current) onClose();
      return;
    }
    if (mounted.current) {
      setFailures(failed);
      setLeftOver(new Set(failed.map(({ itemId }) => itemId)));
      return;
    }
    const [first] = failed;
    toastManager.add({
      type: "error",
      title: `${failed.length} of ${ticketCount(targets.length)} not switched`,
      description: redactSensitiveTextInline(
        [`"${first!.title}": ${first!.message}`, done > 0 ? `${doneLabel}.` : null]
          .filter((part) => part !== null)
          .join(" "),
      ),
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup
        className="max-w-lg"
        data-testid="vibe-switch-model-dialog"
        finalFocus={finalFocus}
      >
        <DialogHeader>
          <DialogTitle className="text-base">Switch model or account</DialogTitle>
          <DialogDescription className="text-xs leading-relaxed">
            The {roleLabel} of{" "}
            <span className="font-medium text-foreground">
              <RedactedInlineText text={item.title} />
            </span>{" "}
            ran out of usage{pausedOn ? ` on ${accountLabel}` : ""}. After a switch the ticket goes
            on as soon as a slot is free.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-3">
          <VibeSwitchModelFields draft={draft} disabled={pending} />
          {leftOver === null ? (
            <div className="flex min-w-0 flex-col gap-1.5">
              <span className={VIBE_FIELD_LABEL_CLASS}>Use it for</span>
              <RadioGroup
                aria-label="Use it for"
                className="gap-1.5"
                value={scope}
                disabled={pending}
                onValueChange={(value) => {
                  setScope(value as SwitchScope);
                  setBoardError(null);
                }}
              >
                <ScopeOption value="ticket" label="Only this ticket" />
                {onAccount.length > 1 ? (
                  <ScopeOption
                    value="account"
                    label={`All ${ticketCount(onAccount.length)} out of usage on ${accountLabel}`}
                    helper="Each one changes only the role it stopped on."
                  />
                ) : null}
                <ScopeOption
                  value="board"
                  disabled={ownModel}
                  label={`The board's ${roleLabel} setting`}
                  helper={
                    ownModel
                      ? `This ticket has its own ${roleLabel} model, so the board's does not reach it.`
                      : `Every ticket without its own ${roleLabel} model uses it, now and later.`
                  }
                />
              </RadioGroup>
              {scope === "account" ? <VibeTicketTitles items={targets} /> : null}
            </div>
          ) : null}
          {boardError ? (
            <p
              role="alert"
              className="rounded-lg border border-destructive/35 bg-destructive/10 px-2.5 py-1.5 text-caption leading-snug wrap-anywhere text-destructive-foreground"
            >
              <RedactedInlineText text={boardError} />
            </p>
          ) : null}
          {failures.length > 0 ? (
            <div
              role="alert"
              className="rounded-lg border border-destructive/35 bg-destructive/10 px-2.5 py-1.5 text-caption leading-snug text-destructive-foreground"
            >
              <p className="font-medium">
                {failures.length} of {ticketCount(total)} not switched
              </p>
              <VibeTicketFailures failures={failures} />
            </div>
          ) : null}
          {targets.length === 0 && !pending ? (
            <p role="status" className={VIBE_FIELD_HELPER_CLASS}>
              Nothing is left to switch here: {leftOver === null ? "the ticket" : "the rest"}{" "}
              already went on.
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" />}>
            {pending || leftOver !== null ? "Close" : "Cancel"}
          </DialogClose>
          <VibeSwitchModelButton
            draft={draft}
            label={
              toBoard
                ? "Switch the board"
                : targets.length > 1
                  ? `Switch ${ticketCount(targets.length)}`
                  : "Switch and go on"
            }
            pending={
              pending
                ? toBoard || total === 1
                  ? "Switching…"
                  : vibeBulkProgressLabel({ kind: "switch-model", settled, total })
                : null
            }
            disabled={pending || (!toBoard && targets.length === 0)}
            onClick={() => void guard.run("switch", toBoard ? switchBoard : switchTickets)}
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
