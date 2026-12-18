import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";

type ConnectionStatusDotProps = {
  tooltipText?: string | null;
  dotClassName: string;
  pingClassName?: string | null;
  onTooltipOpenChange?: (open: boolean) => void;
};

export function ConnectionStatusDot({
  tooltipText,
  dotClassName,
  pingClassName,
  onTooltipOpenChange,
}: ConnectionStatusDotProps) {
  const dotContent = (
    <>
      {pingClassName ? (
        <span
          aria-hidden
          className={cn(
            "absolute inline-flex h-full w-full rounded-full opacity-35",
            pingClassName,
          )}
        />
      ) : null}
      <span className={cn("relative inline-flex size-2 rounded-full", dotClassName)} />
    </>
  );

  if (!tooltipText) {
    return (
      <span className="relative flex size-3 shrink-0 items-center justify-center">
        {dotContent}
      </span>
    );
  }

  const dot = (
    <button
      type="button"
      title={tooltipText}
      aria-label={tooltipText}
      className="relative -mx-1.5 flex size-6 shrink-0 cursor-help items-center justify-center rounded-full outline-none pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="relative flex size-3 items-center justify-center">{dotContent}</span>
    </button>
  );

  return (
    <Tooltip onOpenChange={onTooltipOpenChange}>
      <TooltipTrigger render={dot} />
      <TooltipPopup side="top" className="max-w-80 whitespace-pre-wrap leading-tight">
        {tooltipText}
      </TooltipPopup>
    </Tooltip>
  );
}
