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

/**
 * Fail-closed pre-launch hunk & call-site reachability audit for STALE heavy
 * suites that already have a prior passing commit/receipt. Reused by the
 * verification ledger status block across Deploy, Reviewer, and Merge stages.
 */
export const STALE_HEAVY_SUITE_AUDIT_RULE =
  "Before launching any STALE heavy/whole-system check that has a prior pass, run a brief pre-launch diff & call-site reachability audit from the suite's entrypoints over the complete diff of its invalidating inputs since that pass (listed hunks are excerpts): if every changed hunk is provably unreachable or a no-op on that suite's execution path (e.g., behind an opt-in flag defaulting false only written by an unrelated subsystem, or a method never called on that path), skip re-running and document a fail-closed semantic carry-forward citing the prior passing commit/receipt, changed hunks, and call-site proof; if reachability is ambiguous, dynamic, or touches shared defaults/constructors/wiring used by the suite, or if the suite's own command/tool changed or its invalidating inputs cannot be fully enumerated, fail closed and run the suite.";
