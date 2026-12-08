import type { EnvironmentId } from "@t3tools/contracts";
import { useMemo } from "react";

import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";

export interface MessagesMac {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly primary: boolean;
}

/**
 * The connected computers that can run Messages: every environment whose
 * server is a Mac. Messages lives on that Mac, so a phone, a browser or a
 * Windows PC connected to it configures it remotely; this window's own host
 * comes first.
 */
export function useMessagesMacs(): ReadonlyArray<MessagesMac> {
  const { environments } = useEnvironments();
  const primaryId = usePrimaryEnvironmentId();
  return useMemo(
    () =>
      environments
        .filter((environment) => environment.serverConfig?.environment.platform.os === "darwin")
        .map((environment) => ({
          environmentId: environment.environmentId,
          label: environment.label,
          primary: environment.environmentId === primaryId,
        }))
        .toSorted((left, right) => Number(right.primary) - Number(left.primary)),
    [environments, primaryId],
  );
}

/** Whether Settings › Messages (Mac) applies: some connected computer is a Mac. */
export function useMessagesHostIsMac(): boolean {
  return useMessagesMacs().length > 0;
}
