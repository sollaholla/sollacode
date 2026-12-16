import { formatSharedBackendPoolError } from "~/lib/sharedBackendPresentation";
import { cn } from "~/lib/utils";

import { RedactedInlineText } from "../settings/RedactedSensitiveText";

/**
 * A Shared Backend pool's last error, collapsed to one flowing line, clamped to
 * two lines, with hosts, IPs and emails behind click-to-reveal. Renders nothing
 * when the pool has no error.
 */
export function SharedBackendPoolError(props: {
  readonly error: string | null | undefined;
  readonly className?: string | undefined;
}) {
  const text = formatSharedBackendPoolError(props.error);
  if (text === null) return null;
  return (
    <p
      data-shared-backend-pool-error="true"
      className={cn("mt-1 line-clamp-2 text-destructive [overflow-wrap:anywhere]", props.className)}
    >
      <RedactedInlineText text={text} />
    </p>
  );
}
