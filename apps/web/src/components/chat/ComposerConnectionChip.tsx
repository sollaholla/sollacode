import { WifiOffIcon } from "lucide-react";

import { CONNECTION_LOSS_SHOW_AFTER_MS, useSustained } from "~/hooks/useConnectionLossShown";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  COMPOSER_RAIL_POPUP_NARROW_CLASS_NAME,
  COMPOSER_STATUS_ICON_CHIP_CLASS_NAME,
  COMPOSER_WAITING_CHIP_CLASS_NAME,
} from "./composerStatusIconChip";

/** Same wait as every other connection status; see {@link CONNECTION_LOSS_SHOW_AFTER_MS}. */
export const CONNECTION_CHIP_SHOW_AFTER_MS = CONNECTION_LOSS_SHOW_AFTER_MS;

/**
 * Whether the connection chip shows: at once when the connection failed in a
 * way that needs the person (it gave up), otherwise only once it has been down
 * for {@link CONNECTION_CHIP_SHOW_AFTER_MS}. It leaves as soon as the
 * connection is back.
 */
export function useConnectionChipShown(unavailable: boolean, needsAction: boolean): boolean {
  const waitedLongEnough = useSustained(unavailable, CONNECTION_CHIP_SHOW_AFTER_MS);
  return unavailable && (needsAction || waitedLongEnough);
}

export function ComposerConnectionChip(props: {
  readonly title: string;
  readonly description: string;
  readonly reconnecting: boolean;
  readonly onReconnect: () => void;
  readonly onConnections: () => void;
}) {
  return (
    <Popover>
      <PopoverTrigger
        aria-label={`${props.title} Show connection details.`}
        title={props.title}
        className={cn(COMPOSER_STATUS_ICON_CHIP_CLASS_NAME, COMPOSER_WAITING_CHIP_CLASS_NAME)}
        data-chat-composer-status-chip="connection"
      >
        <WifiOffIcon aria-hidden className="size-3" />
      </PopoverTrigger>
      <PopoverPopup side="top" align="center" className={COMPOSER_RAIL_POPUP_NARROW_CLASS_NAME}>
        <div className="space-y-3 text-xs">
          <p className="font-medium">{props.title}</p>
          <p className="text-muted-foreground">{props.description}</p>
          <div className="flex flex-wrap justify-end gap-1.5">
            <Button size="xs" disabled={props.reconnecting} onClick={props.onReconnect}>
              {props.reconnecting ? "Reconnecting…" : "Reconnect"}
            </Button>
            <Button size="xs" variant="outline" onClick={props.onConnections}>
              Connections
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
