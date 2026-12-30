import { useEffect, useRef } from "react";

import {
  collectProviderAccountHistory,
  markAccountHistoryImported,
  readImportedAccountHistory,
} from "../providerAccountHistoryImport";
import { useProviderUsageStore } from "../providerUsageStore";
import { useEnvironments } from "../state/environments";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";

/**
 * Hands each computer the past accounts this browser remembers from before the
 * computer kept them itself. Once per computer; a failed try is repeated the
 * next time the app opens.
 */
export function ProviderAccountHistoryImportHost() {
  const { environments } = useEnvironments();
  const importHistory = useAtomCommand(serverEnvironment.importProviderAccountHistory, {
    reportFailure: false,
  });
  const triedRef = useRef(new Set<string>());

  useEffect(() => {
    for (const { environmentId, connection, serverConfig } of environments) {
      if (connection.phase !== "connected" || triedRef.current.has(environmentId)) continue;
      // Hosts that predate the history have no place to put it.
      if (!serverConfig?.providers.some((provider) => provider.pastAccounts !== undefined)) {
        continue;
      }
      triedRef.current.add(environmentId);
      if (readImportedAccountHistory().has(environmentId)) continue;
      const accounts = collectProviderAccountHistory(
        useProviderUsageStore.getState().byAccountKey,
        environmentId,
      );
      if (accounts.length === 0) {
        markAccountHistoryImported(environmentId);
        continue;
      }
      void importHistory({ environmentId, input: { accounts } }).then((result) => {
        if (result._tag === "Success") markAccountHistoryImported(environmentId);
      });
    }
  }, [environments, importHistory]);

  return null;
}
