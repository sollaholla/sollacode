export interface DivergedSyncStep {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly commands: ReadonlyArray<string>;
}

export interface DivergedSyncGuidance {
  readonly branchLabel: string;
  readonly upstreamLabel: string;
  readonly remoteName: string;
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly hasWorkingTreeChanges: boolean;
  readonly isDefaultRef: boolean;
  readonly summary: string;
  readonly impact: string;
  readonly policyNote: string;
  readonly steps: ReadonlyArray<DivergedSyncStep>;
}

function extractRemoteNameFromUpstream(upstreamRef: string | null | undefined): string {
  const trimmed = upstreamRef?.trim() ?? "";
  if (!trimmed) return "origin";
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex <= 0) return "origin";
  return trimmed.slice(0, slashIndex);
}

/**
 * Builds plain-language diagnosis and non-destructive manual recovery steps for a
 * branch that has diverged from its upstream tracking ref. Never recommends
 * history-destroying resets or force-pushes.
 */
export function buildDivergedSyncGuidance(input: {
  readonly refName: string | null;
  readonly upstreamRef?: string | null;
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly hasWorkingTreeChanges: boolean;
  readonly isDefaultRef: boolean;
}): DivergedSyncGuidance {
  const branchLabel = input.refName?.trim() || "current branch";
  const upstreamLabel = input.upstreamRef?.trim() || "upstream";
  const remoteName = extractRemoteNameFromUpstream(input.upstreamRef);
  const ahead = Math.max(0, Math.trunc(input.aheadCount));
  const behind = Math.max(0, Math.trunc(input.behindCount));
  const safeBackupBranch = `backup/${branchLabel.replace(/[^A-Za-z0-9._-]+/gu, "-")}-pre-sync`;
  const integrateVerb = input.isDefaultRef ? "merge" : "rebase";
  const integrateCommand = input.isDefaultRef
    ? `git merge ${upstreamLabel}`
    : `git rebase ${upstreamLabel}`;
  const continueCommand = input.isDefaultRef ? "git merge --continue" : "git rebase --continue";
  const abortCommand = input.isDefaultRef ? "git merge --abort" : "git rebase --abort";

  const summary =
    `${branchLabel} has ${ahead} local commit${ahead === 1 ? "" : "s"} not on ${upstreamLabel}, ` +
    `and ${upstreamLabel} has ${behind} commit${behind === 1 ? "" : "s"} not on ${branchLabel}.`;
  const impact =
    "Because both sides have unique commits, fast-forward Pull and standard Push are blocked until the two histories are reconciled. Solla never runs automatic merges, rebases, resets, or force-pushes.";
  const policyNote = input.isDefaultRef
    ? `Default/shared branch policy: prefer merging ${upstreamLabel} so shared history is not rewritten.`
    : `Feature branch policy: rebase onto ${upstreamLabel} before opening or updating a PR (or use \`git merge ${upstreamLabel}\` if you want to avoid rewriting local commits).`;

  const steps: Array<DivergedSyncStep> = [
    {
      id: "preserve",
      title: input.hasWorkingTreeChanges
        ? "1. Preserve uncommitted local changes first"
        : "1. Verify clean working tree and optionally save a safety branch",
      description: input.hasWorkingTreeChanges
        ? "Commit or stash your local edits before integrating upstream so nothing is lost. Creating a local backup branch tip is instant and non-destructive."
        : "Confirm no untracked or uncommitted edits will collide, and optionally save a backup branch pointing to your current HEAD.",
      commands: input.hasWorkingTreeChanges
        ? [
            "git status -sb",
            `git branch ${safeBackupBranch}`,
            'git stash push -u -m "pre-sync-backup"',
          ]
        : ["git status -sb", `git branch ${safeBackupBranch}`],
    },
    {
      id: "fetch",
      title: "2. Refresh remote tracking refs",
      description: `Fetch ${remoteName} first to confirm the ahead/behind counts are not based on stale local tracking data.`,
      commands: [
        `git fetch ${remoteName}`,
        `git rev-list --left-right --count HEAD...${upstreamLabel}`,
      ],
    },
    {
      id: "integrate",
      title: input.isDefaultRef
        ? `3. Merge ${upstreamLabel} into ${branchLabel}`
        : `3. Rebase ${branchLabel} onto ${upstreamLabel}`,
      description: input.isDefaultRef
        ? `Run a standard merge to combine ${upstreamLabel} without rewriting shared commit history.`
        : `Replay your branch commits onto ${upstreamLabel} (or run \`git merge ${upstreamLabel}\` if you prefer a merge commit).`,
      commands: [integrateCommand],
    },
    {
      id: "conflicts",
      title: "4. Resolve any conflicts, or abort safely",
      description: `If Git pauses on conflicts, edit the conflicted files, stage them, and continue the ${integrateVerb}. To cancel at any point and return untouched to step 1, run abort.`,
      commands: [`git add <resolved-files>`, continueCommand, abortCommand],
    },
    {
      id: "verify",
      title: "5. Verify status and retry Sync ref",
      description: input.hasWorkingTreeChanges
        ? "Restore your stashed local edits, confirm ahead/behind counts are no longer diverged, then click Refresh status."
        : "Confirm the branch is aligned or ahead-only, then click Refresh status to retry Push or Pull.",
      commands: input.hasWorkingTreeChanges
        ? ["git stash pop", "git status -sb"]
        : ["git status -sb"],
    },
  ];

  return {
    branchLabel,
    upstreamLabel,
    remoteName,
    aheadCount: ahead,
    behindCount: behind,
    hasWorkingTreeChanges: input.hasWorkingTreeChanges,
    isDefaultRef: input.isDefaultRef,
    summary,
    impact,
    policyNote,
    steps,
  };
}
