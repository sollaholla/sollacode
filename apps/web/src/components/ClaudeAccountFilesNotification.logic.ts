import type {
  EnvironmentId,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderSeparateAccountFile,
} from "@t3tools/contracts";

const listFormat = new Intl.ListFormat("en", { style: "long", type: "conjunction" });

/**
 * What a login says about the shared Claude files it keeps its own version of.
 * It can't say who changed what: on a first start only the difference is known.
 */
export function separateAccountFilesText(
  files: ReadonlyArray<ServerProviderSeparateAccountFile>,
): string | null {
  if (files.length === 0) return null;
  const names = listFormat.format(files.map((entry) => entry.file));
  const [differs, them] = files.length === 1 ? ["differs", "it"] : ["differ", "them"];
  return `Keeps its own ${names}, which ${differs} from your main Claude folder. To share ${them} again, save any changes you want to keep, then delete ${them} from this login's folder.`;
}

export interface ClaudeAccountFilesNotice {
  /** Identifies the login on its computer. */
  readonly loginKey: string;
  readonly loginName: string;
  /** Set only for a computer other than the one this app belongs to. */
  readonly computerName: string | null;
  readonly files: ReadonlyArray<ServerProviderSeparateAccountFile & { readonly key: string }>;
}

interface NoticeEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: { readonly phase: string };
  readonly serverConfig: { readonly providers: ReadonlyArray<ServerProvider> } | null;
}

const loginKeyOf = (environmentId: EnvironmentId, instanceId: ProviderInstanceId) =>
  `${environmentId}:${instanceId}`;

/**
 * Every enabled login on a connected computer, with the files it keeps for
 * itself. A login with none is listed too, so its open notice can be closed.
 */
export function collectClaudeAccountFilesNotices(
  environments: ReadonlyArray<NoticeEnvironment>,
  primaryEnvironmentId: EnvironmentId | null,
): ReadonlyArray<ClaudeAccountFilesNotice> {
  return environments.flatMap(({ environmentId, label, connection, serverConfig }) =>
    connection.phase !== "connected" || serverConfig === null
      ? []
      : serverConfig.providers
          .filter((provider) => provider.enabled && provider.driver === "claudeAgent")
          .map((provider) => {
            const loginKey = loginKeyOf(environmentId, provider.instanceId);
            return {
              loginKey,
              loginName: provider.displayName?.trim() || String(provider.instanceId),
              computerName: environmentId === primaryEnvironmentId ? null : label,
              files: (provider.separateAccountFiles ?? []).map((entry) => ({
                ...entry,
                key: `${loginKey}:${entry.file}:${entry.since}`,
              })),
            };
          }),
  );
}
