import { sharedTurnNotice } from "@t3tools/client-runtime/state/queued-turn-promotion";
import type { MenuAction } from "@react-native-menu/menu";
import type { SharedProviderDisplay } from "@t3tools/client-runtime/state/provider-capacity";
import type { ModelSelection } from "@t3tools/contracts";

export function sharedProviderMenu(
  shared: NonNullable<SharedProviderDisplay>,
  allowed?: (selection: ModelSelection) => boolean,
): MenuAction[] {
  const status =
    shared.turnState === "active" ||
    shared.turnState === "working" ||
    shared.turnState === "waiting" ||
    shared.turnState === "checking"
      ? "Using shared settings"
      : shared.turnState === "unconfirmed" || shared.turnState === "standard"
        ? "Current turn unconfirmed"
        : sharedTurnNotice(shared.turnState);
  return [
    ...(status ? [{ id: "shared-state", title: status, attributes: { disabled: true } }] : []),
    { id: "shared-model", title: shared.model, attributes: { disabled: true } },
    { id: "shared-account", title: `Account · ${shared.account}`, attributes: { disabled: true } },
    ...shared.alternatives.map(({ title, selection }) => ({
      id: `model:${selection.instanceId}:${selection.model}`,
      title: `Switch to ${title}`,
      attributes: { disabled: allowed ? !allowed(selection) : false },
    })),
  ];
}
