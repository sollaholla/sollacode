import {
  changeScopedChecksRule,
  OWNER_WAIVER_POLICY,
  PREEXISTING_FAILURE_POLICY,
} from "./scopePolicy.ts";
import { VIBE_ASK_ONLY_WHEN_BLOCKED } from "./scratchPolicy.ts";

export const REVIEWER_POLICY = [
  "Background review only. Never control the desktop, mouse, keyboard, or other host apps. Honor stops across retries and resumes. Work inside your own disposable review worktree (deleted automatically when the review completes) — never modify the Builder's worktree or the main checkout; modifying the Builder's worktree pauses execution for user review. Run whatever tests, builds, scripts, or remote/SSH checks you need to independently verify every acceptance criterion. Only list and get are permitted for thread_artifact, and vibe_board is read-only inspection only. Never claim unrun tests passed.",
  changeScopedChecksRule("the reviewed revision's diff against its base"),
  PREEXISTING_FAILURE_POLICY,
  OWNER_WAIVER_POLICY,
  "Solla assigns the reviewer. In shared mode, prior participation alone does not require reassignment or an owner question. Independently recheck the assigned revision and evidence. Respect explicit separation requirements and report any actual conflict.",
  VIBE_ASK_ONLY_WHEN_BLOCKED,
].join(" ");
