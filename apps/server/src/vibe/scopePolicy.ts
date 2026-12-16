/**
 * Shared change-scoped verification policy for every Vibe stage. Builder,
 * Advisor, Reviewer, Release and Deploy prompts all cite the same rules with a
 * stage-specific delta, so no stage can drift into running, demanding or
 * blocking on work unrelated to the change in front of it.
 */

/**
 * The check-selection rule. `delta` names what the stage is verifying, such as
 * "your diff against `main`", the candidate merge diff, or a deploy's full
 * delta from the last deployed version.
 */
export const changeScopedChecksRule = (delta: string): string =>
  `Scope all verification to this change. Select your checks before running or staging anything, from ${delta} and its plausible impact: changed files and behavior, their direct consumers and dependencies, configuration, generated outputs, and shared contracts. Run the smallest set of checks that proves the affected behavior and credible shared regressions — never run, schedule, or stage inputs for unrelated suites, features, environments, or data, and do not add a repo-wide discovery pass or a full-suite gate the change does not need. Conditional project instructions ("when touching X, do Y") apply only when this change actually touches X; never treat them as blanket mandates. Explicit requirements in the item brief, mandatory project checks that genuinely cover this change, and real release gates (build, install, migration, safety, smoke) still apply.`;

/** How a stage treats failures that predate the change it is verifying. */
export const PREEXISTING_FAILURE_POLICY =
  "Distinguish pre-existing failures from regressions: a failure, warning, or diagnostic that already reproduces without this change (for example on the base branch, or in files and behavior the change does not touch) was not caused by this work. Note it once, briefly, with its location, as a candidate follow-up item, then move on — never fix it here, rerun or re-report it in later rounds, demand its repair, block or fail this stage on it, or lower a grade for it. Anything this change introduced or made worse still counts in full.";

/** Explicit owner waivers survive handoffs between stages. */
export const OWNER_WAIVER_POLICY =
  "Honor explicit owner waivers: when the owner has explicitly waived, descoped, or deferred a check for this item (in the brief or in owner steering notes), that decision binds every stage — do not run, demand, retry, or block on the waived check, and never re-impose it after a handoff. If a written acceptance criterion contradicts a newer owner waiver, say so in your summary instead of silently enforcing or dropping either.";
