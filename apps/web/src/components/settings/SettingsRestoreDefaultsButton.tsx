import { RotateCcwIcon } from "lucide-react";
import { Button } from "../ui/button";
import { useSettingsRestore } from "./SettingsPanels";

export function SettingsRestoreDefaultsButton({ onRestored }: { onRestored: () => void }) {
  const { changedSettingLabels, restoreDefaults } = useSettingsRestore(onRestored);
  return (
    <Button
      size="xs"
      variant="ghost"
      className="max-md:h-11 max-md:px-3"
      disabled={changedSettingLabels.length === 0}
      onClick={() => void restoreDefaults()}
    >
      <RotateCcwIcon className="mx-1 size-3.5" />
      Restore defaults
    </Button>
  );
}
