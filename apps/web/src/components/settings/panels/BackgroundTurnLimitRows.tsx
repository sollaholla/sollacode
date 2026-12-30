import {
  DEFAULT_SERVER_SETTINGS,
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

const LABEL = "Automatic turns per provider in Shared Backend";

export function BackgroundTurnLimitRows() {
  const perProvider = usePrimarySettings((settings) => settings.backgroundTurnLimits.perProvider);
  const update = useUpdatePrimarySettings();
  return (
    <SettingsRow
      title={LABEL}
      description="Each provider has its own limit for scheduled tasks and automatic follow-ups. Your messages don’t count. Standard mode has no limit."
      resetAction={
        perProvider === DEFAULTS.perProvider ? null : (
          <SettingResetButton
            label="Shared Backend automatic turn limit"
            onClick={() => void update({ backgroundTurnLimits: DEFAULTS })}
          />
        )
      }
      control={
        <TurnLimitField
          saved={perProvider}
          onSave={(next) => update({ backgroundTurnLimits: { perProvider: next } })}
        />
      }
    />
  );
}

/** Saves a finished number, not each keystroke: typing 12 must never apply 1 on the way. */
function TurnLimitField(props: {
  readonly saved: number;
  readonly onSave: (next: number) => Promise<boolean>;
}) {
  const { saved } = props;
  const [seen, setSeen] = useState(saved);
  const [draft, setDraft] = useState<{ value: number | null; accepted: boolean } | null>(null);
  const saving = useRef(0);
  if (seen !== saved) {
    setSeen(saved);
    if (draft?.accepted || draft?.value === saved) setDraft(null);
  }

  const commit = async (next: number | null) => {
    if (next === null || (next === saved && saving.current === 0)) return setDraft(null);
    const value = Math.min(
      MAX_BACKGROUND_TURNS_PER_PROVIDER,
      Math.max(MIN_BACKGROUND_TURN_LIMIT, next),
    );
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
      min={MIN_BACKGROUND_TURN_LIMIT}
      max={MAX_BACKGROUND_TURNS_PER_PROVIDER}
      step={1}
      format={WHOLE_NUMBER}
      size="sm"
      className="w-32 max-sm:min-w-32 pointer-coarse:min-w-32"
      onValueChange={(value) => setDraft({ value, accepted: false })}
      onValueCommitted={(value) => void commit(value)}
    >
      <NumberFieldGroup>
        <NumberFieldDecrement
          className="max-sm:min-w-0 pointer-coarse:min-w-0"
          aria-label="Decrease automatic turns per provider in Shared Backend"
        />
        <NumberFieldInput
          className="max-sm:h-8! max-sm:leading-8! pointer-coarse:h-8! pointer-coarse:leading-8!"
          aria-label={LABEL}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
        <NumberFieldIncrement
          className="max-sm:min-w-0 pointer-coarse:min-w-0"
          aria-label="Increase automatic turns per provider in Shared Backend"
        />
      </NumberFieldGroup>
    </NumberField>
  );
}
