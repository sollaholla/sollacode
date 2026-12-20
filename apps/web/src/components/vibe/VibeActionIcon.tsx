import { CompassIcon } from "lucide-react";
import { cn } from "../../lib/utils";

const actionIcons = {
  steer: CompassIcon,
};

const iconSizes = {
  card: "size-2.5",
  detail: "size-3",
  toolbar: "size-3.5",
  heading: "size-4",
};

export function VibeActionIcon({
  action,
  size,
  className,
}: {
  readonly action: keyof typeof actionIcons;
  readonly size: keyof typeof iconSizes;
  readonly className?: string | undefined;
}) {
  const Icon = actionIcons[action];
  return (
    <Icon
      aria-hidden="true"
      data-vibe-action-icon={action}
      className={cn("shrink-0", iconSizes[size], className)}
    />
  );
}
