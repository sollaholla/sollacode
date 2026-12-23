import {
  DEFAULT_SERVER_SETTINGS,
  MAX_BACKGROUND_TURNS_GLOBAL,
  MAX_BACKGROUND_TURNS_PER_PROVIDER,
  MIN_BACKGROUND_TURN_LIMIT,
} from "@t3tools/contracts";
import { useRef, useState } from "react";

import { usePrimarySettings, useUpdatePrimarySettings } from "../../../hooks/useSettings";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../../ui/number-field";
import { SettingResetButton, SettingsRow } from "../settingsLayout";

const DEFAULTS = DEFAULT_SERVER_SETTINGS.backgroundTurnLimits;
const WHOLE_NUMBER: Intl.NumberFormatOptions = { maximumFractionDigits: 0 };

/** How many automatic turns this computer runs at once. Changes apply without a restart. */
export function BackgroundTurnLimitRows() {
  const { perProvider, global } = usePrimarySettings((settings) => settings.backgroundTurnLimits);
  const update = useUpdatePrimarySettings();
  const isDefault = perProvider === DEFAULTS.perProvider && global === DEFAULTS.global;
  // Both go in one patch: either default alone can contradict the other's saved value.
  const reset = isDefault ? null : (
    <SettingResetButton
      label="both automatic turn limits"
      onClick={() => void update({ backgroundTurnLimits: DEFAULTS })}
    />
  );

  return (
    <>
      <SettingsRow
        title="Automatic turns per provider"
        description="How many scheduled tasks and chats continuing on their own can run at once on one provider. More wait for a free place. Messages you send never wait. Can’t be more than the total below."
        resetAction={perProvider === DEFAULTS.perProvider ? null : reset}
        control={
          <TurnLimitField
            label="Automatic turns per provider"
            saved={perProvider}
            min={MIN_BACKGROUND_TURN_LIMIT}
            max={Math.min(MAX_BACKGROUND_TURNS_PER_PROVIDER, global)}
            onSave={(next) => update({ backgroundTurnLimits: { perProvider: next } })}
          />
        }
      />
      <SettingsRow
        title="Automatic turns in total"
        description="The same limit across all providers together. Lowering a limit never stops a turn that is already running."
        resetAction={global === DEFAULTS.global ? null : reset}
        control={
          <TurnLimitField
            label="Automatic turns in total"
            saved={global}
            min={perProvider}
            max={MAX_BACKGROUND_TURNS_GLOBAL}
            onSave={(next) => update({ backgroundTurnLimits: { global: next } })}
          />
        }
      />
    </>
  );
}

/** Saves a finished number, not each keystroke: typing 12 must never apply 1 on the way. */
function TurnLimitField(props: {
  readonly label: string;
  readonly saved: number;
  readonly min: number;
  readonly max: number;
  readonly onSave: (next: number) => Promise<boolean>;
}) {
  const { label, saved, min, max } = props;
  const [seen, setSeen] = useState(saved);
  const [draft, setDraft] = useState<{ value: number | null; accepted: boolean } | null>(null);
  const saving = useRef(0);
  if (seen !== saved) {
    setSeen(saved);
    if (draft?.accepted || draft?.value === saved) setDraft(null);
  }

  const commit = async (next: number | null) => {
    if (next === null || (next === saved && saving.current === 0)) return setDraft(null);
    const value = Math.min(max, Math.max(min, next));
    setDraft({ value, accepted: false });
    saving.current += 1;
    const accepted = await props.onSave(value);
    saving.current -= 1;
    // Anything typed since then stays.
    setDraft((current) =>
      current?.value !== value ? current : accepted ? { value, accepted } : null,
    );
  };

  return (
    <NumberField
      value={draft ? draft.value : saved}
      min={min}
      max={max}
      step={1}
      format={WHOLE_NUMBER}
      size="sm"
      className="w-32"
      onValueChange={(value) => setDraft({ value, accepted: false })}
      onValueCommitted={(value) => void commit(value)}
    >
      <NumberFieldGroup>
        <NumberFieldDecrement aria-label={`Decrease ${label.toLowerCase()}`} />
        <NumberFieldInput
          aria-label={label}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
        <NumberFieldIncrement aria-label={`Increase ${label.toLowerCase()}`} />
      </NumberFieldGroup>
    </NumberField>
  );
}
