/**
 * The account a chat's next turn runs on.
 *
 * Work in flight stays on its session's account. Otherwise the next turn runs
 * on the saved assignment, even while an idle or failed session is still open
 * on the account that assignment replaced: the server moves that session when
 * the turn starts. Reading the stale session instead listed chats that Settings
 * had already moved as still on the old account, and parked a message sent
 * after a move behind the old account's expired sign-in (2026-12-09).
 */
export function threadNextTurnInstanceId<Id extends string>(thread: {
  readonly modelSelection: { readonly instanceId: Id };
  readonly session?:
    | { readonly status: string; readonly providerInstanceId?: Id | null | undefined }
    | null
    | undefined;
}): Id {
  const session = thread.session;
  if (session?.status === "running" && session.providerInstanceId != null) {
    return session.providerInstanceId;
  }
  return thread.modelSelection.instanceId;
}
