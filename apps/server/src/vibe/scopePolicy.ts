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
  `Scope verification to ${delta} and its plausible impact (changed files/behavior, direct consumers, config, generated outputs, shared contracts). Run the smallest check set proving affected behavior and credible regressions — skip unrelated suites, data, or full-suite gates. Apply conditional project rules ("when touching X, do Y") only when touching X. Explicit brief criteria, applicable mandatory project checks, and real release gates (build/install/migration/safety/smoke) still apply.`;

/** How a stage treats failures that predate the change it is verifying. */
export const PREEXISTING_FAILURE_POLICY =
  "Distinguish pre-existing failures from regressions: if a failure/diagnostic already reproduces without this change (e.g., on the base branch or untouched code), note it once briefly with location as a follow-up candidate and move on — never fix, rerun, block, or downgrade for it. Regressions caused or worsened here still count in full.";

/** Explicit owner waivers survive handoffs between stages. */
export const OWNER_WAIVER_POLICY =
  "Honor explicit owner waivers/descoping from the brief or owner steering across every stage — do not run, demand, retry, or block on waived checks, and note any contradiction with written criteria in your summary.";
