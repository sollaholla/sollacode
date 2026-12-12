import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect } from "react";

import { useClientSettings, useUpdateEnvironmentSettings } from "../hooks/useSettings";
import { serverEnvironment } from "../state/server";

function MigrateHost({ environmentId }: { environmentId: EnvironmentId }) {
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const update = useUpdateEnvironmentSettings(environmentId);
  const unset = settings !== null && settings.askFewerQuestionsEnabled === undefined;
  useEffect(() => {
    if (unset) void update({ initializeAskFewerQuestions: true });
  }, [unset, update]);
  return null;
}

/** A legacy opt-in applied to every host, including secondary and relay connections. */
export function AskFewerQuestionsMigration({
  environments,
}: {
  environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly connection: { readonly phase: EnvironmentConnectionPhase };
  }>;
}) {
  const optedIn = useClientSettings((settings) => settings.askFewerQuestions);
  if (!optedIn) return null;
  return environments.map(({ environmentId, connection }) =>
    connection.phase === "connected" ? (
      <MigrateHost key={environmentId} environmentId={environmentId} />
    ) : null,
  );
}
