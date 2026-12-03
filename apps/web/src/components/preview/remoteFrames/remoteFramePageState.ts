import type {
  DesktopPreviewTabState,
  PreviewAccountPrompt,
  PreviewAgentPointer,
  PreviewDownloadApproval,
  PreviewRemoteFramePageState,
  PreviewRemoteSavedLogin,
  PreviewSessionSnapshot,
} from "@t3tools/contracts";

function maskUsernameHint(rawUsername: string): string {
  const username = rawUsername.trim();
  if (username.length === 0) return "";
  const atIndex = username.indexOf("@");
  if (atIndex > 0 && atIndex < username.length - 1) {
    const local = username.slice(0, atIndex);
    const domainLabel = username.slice(atIndex + 1).split(".")[0] ?? "";
    const maskedLocal =
      local.length >= 4 ? `${local.slice(0, 2)}…${local.slice(-1)}` : `${local.slice(0, 2)}…`;
    const maskedDomain = domainLabel.length > 0 ? `${domainLabel.slice(0, 2)}…` : "…";
    return `${maskedLocal}@${maskedDomain}`;
  }
  return username.length >= 4
    ? `${username.slice(0, 2)}…${username.slice(-1)}`
    : `${username.slice(0, 2)}…`;
}

function formatRemoteSavedLoginHint(input: {
  readonly username: string;
  readonly label?: string | undefined;
  readonly pageHost: string | undefined;
  readonly index: number;
  readonly total: number;
}): string {
  const rawLabel = input.label?.trim() ?? "";
  // Never emit a label that looks like an email address or merely repeats the current host.
  const safeLabel =
    rawLabel.length > 0 &&
    !rawLabel.includes("@") &&
    rawLabel.toLowerCase() !== (input.pageHost ?? "").toLowerCase()
      ? rawLabel
      : "";
  const maskedUser = maskUsernameHint(input.username);
  let hint: string;
  if (safeLabel && maskedUser) {
    hint = `${safeLabel} · ${maskedUser}`;
  } else if (safeLabel) {
    hint = safeLabel;
  } else if (maskedUser) {
    hint = input.total > 1 ? `${maskedUser} (${input.index + 1})` : maskedUser;
  } else {
    hint = `Saved login ${input.index + 1}`;
  }
  return hint.length > 64 ? `${hint.slice(0, 63)}…` : hint;
}

export function remoteSavedLogins(
  prompts: readonly PreviewAccountPrompt[] | undefined,
  url: string,
): readonly PreviewRemoteSavedLogin[] {
  const parsed = URL.parse(url);
  const origin = parsed?.origin;
  const pageHost = parsed?.hostname;
  const login = prompts?.find((prompt) => prompt.kind === "fill-saved" && prompt.origin === origin);
  if (login?.kind !== "fill-saved") return [];
  const choices: readonly {
    readonly promptId: string;
    readonly username: string;
    readonly label?: string | undefined;
  }[] = login.choices?.length ? login.choices : [{ promptId: login.id, username: login.username }];
  const bounded = choices.slice(0, 16);
  return bounded.map(({ promptId, username, label }, index) => ({
    promptId,
    accountHint: formatRemoteSavedLoginHint({
      username,
      label,
      pageHost,
      index,
      total: bounded.length,
    }),
  }));
}

/**
 * What a remote viewer shows around a watched tab's picture: its address and
 * title, whether it is loading, the downloads it holds for an answer, and
 * where the agent's cursor is. The desktop's own tab state is the freshest
 * source; the server's session record covers a tab the desktop has not
 * reported on yet.
 */
export function remoteFramePageState(input: {
  readonly desktop: DesktopPreviewTabState | undefined;
  readonly session: PreviewSessionSnapshot | undefined;
  readonly pendingDownloadApprovals: ReadonlyArray<PreviewDownloadApproval> | undefined;
  readonly agentPointer: PreviewAgentPointer | null;
}): PreviewRemoteFramePageState | null {
  const desktopNav = input.desktop?.navStatus;
  const sessionNav = input.session?.navStatus;
  let url: string;
  let title: string;
  let loading: boolean;
  if (desktopNav !== undefined) {
    url = desktopNav.kind === "Idle" ? "about:blank" : desktopNav.url;
    title = desktopNav.kind === "Idle" ? "" : desktopNav.title;
    loading = desktopNav.kind === "Loading";
  } else if (sessionNav !== undefined) {
    url = sessionNav._tag === "Idle" ? "about:blank" : sessionNav.url;
    title = sessionNav._tag === "Idle" ? "" : sessionNav.title;
    loading = sessionNav._tag === "Loading";
  } else {
    return null;
  }
  const approvals = input.desktop?.pendingDownloadApprovals ?? input.pendingDownloadApprovals ?? [];
  const savedLogins = remoteSavedLogins(input.desktop?.accountPrompts, url);
  return {
    url,
    title,
    loading,
    ...(savedLogins.length === 0 ? {} : { savedLogins }),
    ...(approvals.length === 0
      ? {}
      : {
          pendingDownloadApprovals: approvals.map((approval) => ({
            id: approval.id,
            domain: approval.domain,
            fileName: approval.fileName,
          })),
        }),
    ...(input.agentPointer === null ? {} : { agentPointer: input.agentPointer }),
  };
}
