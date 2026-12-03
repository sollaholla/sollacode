import { CheckIcon, Minimize2Icon } from "lucide-react";
import { memo } from "react";

import { formatContextWindowTokens } from "~/lib/contextWindow";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { ComposerControl, ComposerControlIcon } from "./ComposerControl";

/**
 * Sits beside Send when the next message to a Claude chat would re-read a
 * large history whose cached copy has expired. It opens a menu with the two
 * things the next message can do, the current one marked: compact the history
 * first, or keep it all for this chat.
 *
 * The server makes the decision from the same rule and the same reading
 * (`@t3tools/shared/idleCompaction`). This only shows it and lets the person
 * opt this chat out.
 */
export const IdleCompactionChip = memo(function IdleCompactionChip(props: {
  readonly usedTokens: number;
  readonly kept: boolean;
  readonly compact: boolean;
  /** On a phone the footer has no room to spare: the icon alone, the rest in the menu. */
  readonly iconOnly?: boolean;
  readonly disabled: boolean;
  readonly onKeptChange: (kept: boolean) => void;
}) {
  const tokens = formatContextWindowTokens(props.usedTokens);
  const value = props.kept ? "keep" : "compact";
  return (
    <Menu>
      <MenuTrigger
        render={
          <ComposerControl
            type="button"
            data-chat-composer-idle-compaction={value}
            className="shrink-0 tabular-nums data-[chat-composer-idle-compaction=compact]:bg-surface-hover data-[chat-composer-idle-compaction=compact]:text-foreground"
            aria-label={
              props.kept
                ? `The next message keeps all ${tokens} tokens of history. Change`
                : `The next message compacts ${tokens} tokens of history first. Change`
            }
            disabled={props.disabled}
          />
        }
      >
        <ComposerControlIcon icon={Minimize2Icon} />
        {props.compact || props.iconOnly ? null : <span>{props.kept ? "Keep" : "Compact"}</span>}
        {props.iconOnly ? null : <span className="text-muted-foreground">{tokens}</span>}
      </MenuTrigger>
      <MenuPopup align="end" side="top" className="w-72 max-w-[calc(100vw-1.5rem)]">
        <div className="px-2 pt-1.5 pb-1 text-xs text-muted-foreground">
          This chat's cached copy has expired. Before your next message:
        </div>
        <MenuRadioGroup
          value={value}
          onValueChange={(next) => {
            if (next === value) return;
            props.onKeptChange(next === "keep");
          }}
        >
          <Option
            value="compact"
            selected={!props.kept}
            title="Compact first"
            detail={`Summarizes the ${tokens} tokens of history, so the message costs far less.`}
          />
          <Option
            value="keep"
            selected={props.kept}
            title="Keep full history"
            detail={`Re-reads all ${tokens} tokens at full price.`}
          />
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
});

function Option(props: { value: string; selected: boolean; title: string; detail: string }) {
  return (
    <MenuRadioItem value={props.value} className="items-start py-2">
      <span className="flex items-start gap-2">
        <CheckIcon
          aria-hidden
          className={props.selected ? "mt-0.5 size-4" : "mt-0.5 size-4 opacity-0"}
        />
        <span className="min-w-0">
          <span className="block">{props.title}</span>
          <span className="block whitespace-normal text-xs text-muted-foreground">
            {props.detail}
          </span>
        </span>
      </span>
    </MenuRadioItem>
  );
}
