import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Globe2Icon } from "lucide-react";

import { useThreadDiscoveredPorts } from "~/portDiscoveryState";

/**
 * A small globe on a chat's sidebar row while servers it started are still
 * listening, so a forgotten dev server is visible without opening the
 * browser's server list. The tooltip names them.
 */
export function ThreadServersIndicator(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const ports = useThreadDiscoveredPorts({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  if (ports.length === 0) return null;
  const names = ports
    .map((port) => `${port.label ?? port.processName ?? "Server"} on ${port.port}`)
    .join(", ");
  const description =
    ports.length === 1
      ? `1 server this chat started is running: ${names}`
      : `${ports.length} servers this chat started are running: ${names}`;
  return (
    <span
      role="img"
      aria-label={description}
      title={description}
      data-testid="thread-servers-indicator"
      className="inline-flex shrink-0 items-center text-emerald-600 dark:text-emerald-400"
    >
      <Globe2Icon className="size-3" />
    </span>
  );
}
