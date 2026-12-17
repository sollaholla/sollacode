import { sharedTurnNotice } from "@t3tools/client-runtime/state/queued-turn-promotion";
import { Link } from "@tanstack/react-router";
import { ArrowUpRightIcon, ShieldCheckIcon, SlidersHorizontalIcon } from "lucide-react";
import type { ProviderInstanceId } from "@t3tools/contracts";
import type { SharedProviderDisplay } from "@t3tools/client-runtime/state/provider-capacity";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { RedactedInlineText } from "../settings/RedactedSensitiveText";

export function SharedProviderMenu(props: {
  shared: NonNullable<SharedProviderDisplay>;
  identity: string | undefined;
  canEdit: boolean;
  onSelect: (instanceId: ProviderInstanceId, model: string) => void;
  onClose: () => void;
  onManageRestrictions: (() => void) | undefined;
  disabledReason: (instanceId: ProviderInstanceId, model: string) => string | null;
}) {
  const { shared } = props;
  const notice =
    shared.turnState === "unconfirmed" || shared.turnState === "standard"
      ? "Current turn unconfirmed"
      : sharedTurnNotice(shared.turnState);
  return (
    <div className="min-w-0 text-[13px]">
      <div className="flex items-center gap-2 px-2 pt-1 pb-2.5">
        <ProviderInstanceIcon
          driverKind={shared.driver}
          displayName={shared.title}
          iconClassName="size-5"
        />
        <span className="min-w-0 flex-1 truncate text-sm font-semibold">{shared.title}</span>
        <span className="rounded-md bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-primary">
          {shared.turnState === "active" ||
          shared.turnState === "working" ||
          shared.turnState === "waiting" ||
          shared.turnState === "checking"
            ? "Shared mode active"
            : notice
              ? "Shared settings"
              : "Shared mode"}
        </span>
      </div>
      {notice && (
        <p
          role="status"
          className="mx-2 mb-3 rounded-lg bg-muted px-2 py-1.5 text-xs text-muted-foreground"
        >
          {notice}. The choices below apply to the next turn.
        </p>
      )}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 px-2 pb-3">
        <dt className="text-muted-foreground">Model</dt>
        <dd className="text-right font-medium wrap-anywhere">{shared.model}</dd>
        <dt className="text-muted-foreground">Account</dt>
        <dd className="text-right font-medium wrap-anywhere">
          {props.identity ? <RedactedInlineText text={props.identity} /> : shared.account}
        </dd>
      </dl>
      <div className="border-t border-border/70 pt-1">
        {props.canEdit ? (
          <Link
            to="/settings/general"
            hash="setting-general-chat-mode"
            onClick={props.onClose}
            className="flex min-h-9 items-center gap-2 rounded-lg px-2 text-foreground hover:bg-accent focus-visible:bg-accent"
          >
            <SlidersHorizontalIcon className="size-4 text-muted-foreground" aria-hidden />
            Shared Backend settings
            <ArrowUpRightIcon className="ml-auto size-3.5 text-muted-foreground" aria-hidden />
          </Link>
        ) : (
          <p className="px-2 py-1.5 text-xs text-muted-foreground">
            Managed in this environment’s Shared Backend settings.
          </p>
        )}
        {props.onManageRestrictions && (
          <button
            type="button"
            onClick={() => {
              props.onClose();
              props.onManageRestrictions?.();
            }}
            className="flex min-h-9 w-full items-center gap-2 rounded-lg px-2 hover:bg-accent focus-visible:bg-accent"
          >
            <ShieldCheckIcon className="size-4 text-muted-foreground" aria-hidden />
            Model restrictions
          </button>
        )}
      </div>
      {shared.alternatives.length > 0 && (
        <div className="mt-1 border-t border-border/70 pt-1">
          <p className="px-2 py-1.5 text-xs text-muted-foreground">Switch provider for this chat</p>
          {shared.alternatives.map(({ driver, title, selection }) => {
            const reason = props.disabledReason(selection.instanceId, selection.model);
            return (
              <button
                key={driver}
                type="button"
                disabled={Boolean(reason)}
                title={reason ?? undefined}
                onClick={() => props.onSelect(selection.instanceId, selection.model)}
                className="flex min-h-9 w-full items-center gap-2 rounded-lg px-2 hover:enabled:bg-accent focus-visible:bg-accent disabled:opacity-50"
              >
                <ProviderInstanceIcon
                  driverKind={driver}
                  displayName={title}
                  iconClassName="size-4"
                />
                {title}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
