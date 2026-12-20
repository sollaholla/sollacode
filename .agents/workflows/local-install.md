# Local Install Deploy Workflow

Builds and installs the latest Solla Code desktop release onto this machine (and any reachable Windows Tailscale SSH peer) after a Vibe release merges.

Attach this file in **Release → Deploy → Workflow file(s)** as:

```text
.agents/workflows/local-install.md
```

## 0. Resume & Idempotency Check (Run First)

Installing Solla Code locally restarts the running `/Applications/Solla Code.app` process that hosts this Deploy Agent chat. After the relaunch, Vibe automatically resumes this thread to finish reporting the deploy outcome.

**Before starting any build**, check whether this deployment already triggered an install in an earlier turn of this chat:

1. Inspect recent installer output:
   ```bash
   tail -n 30 release/desktop-release-install.log 2>/dev/null || true
   ```
2. If you already ran `scripts/build-install-desktop-release.ts` earlier in this chat:
   - **If the log shows a new `Solla Code <version> is healthy at http://127.0.0.1:<port>/` line** after the install you triggered (and no subsequent rollback), **do NOT rebuild or re-run the installer**. Skip directly to **Step 4** to verify the app version and submit `status: "succeeded"`.
   - **If the log shows a failure or rollback** (for example `The updated app did not become healthy; restoring the previous app.`), **do NOT retry in a loop**. Skip directly to **Step 4** and submit `status: "failed"` with `failureCategory: "rollout"` and the exact error lines from the log.

## 1. Preflight Checks

When GitHub distribution is requested, before accepting a public pin or starting either install,
verify the public destination and current origin/main through the approved workflow. Use the
exact full deployment SHA with `node scripts/check-public-safety.ts --public-pin <sha>`.
If no pin was supplied, resolve the intended target once and use pinned mode. Append
`--public-distribution` to the installer command in that invocation. Stop on a failed check,
report the publication blocker and preserve any verified installs. Never retry an unchanged
blocked pin to diagnose publication. Local-only installs do not set this flag.
The metadata check does not replace pre-push, CI or owner approval.

Run from the repository root (`workspaceRoot`):

1. **Choose pinned-commit mode vs. branch-tip mode:**
   - **Pinned-commit mode (when the release prompt says `Deploy only the pinned commit <pinned-sha>`):**
     - Do **not** require `workspaceRoot` `HEAD` to equal `<pinned-sha>` or `<targetBranch>`, and do **not** fail because `<targetBranch>` moved ahead while this deploy was queued, paused, or draining or because `workspaceRoot` has local uncommitted changes. `scripts/build-install-desktop-release.ts` with `T3CODE_DEPLOY_COMMIT=<pinned-sha>` builds from a clean, isolated temporary detached worktree pinned to `<pinned-sha>` while leaving `workspaceRoot` untouched.
     - Verify the pinned commit, every landed commit listed in the release context, manifest versions at `<pinned-sha>`, and the installed macOS app version without modifying `workspaceRoot`:
       ```bash
       git rev-parse --verify --quiet "<pinned-sha>^{commit}"
       git merge-base --is-ancestor "<landed-sha>" "<pinned-sha>" # repeat for each landed commit
       node -e '
         const cp = require("node:child_process");
         const sha = process.argv[1];
         const read = (p) => JSON.parse(cp.execFileSync("git", ["show", `${sha}:${p}`], { encoding: "utf8" })).version;
         console.log(JSON.stringify({
           server: read("apps/server/package.json"),
           desktop: read("apps/desktop/package.json"),
           web: read("apps/web/package.json"),
           contracts: read("packages/contracts/package.json"),
         }));
       ' "<pinned-sha>"
       /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' '/Applications/Solla Code.app/Contents/Info.plist' 2>/dev/null || true
       ```
     - Enforce all three version checks below against `<pinned-sha>`'s manifests (not `workspaceRoot`'s moving `HEAD`).
   - **Branch-tip / unpinned mode (when no pinned commit is specified):**
     ```bash
     git rev-parse --abbrev-ref HEAD
     git rev-parse HEAD
     git status --porcelain
     node -p "JSON.stringify({ server: require('./apps/server/package.json').version, desktop: require('./apps/desktop/package.json').version, web: require('./apps/web/package.json').version, contracts: require('./packages/contracts/package.json').version })"
     /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' '/Applications/Solla Code.app/Contents/Info.plist' 2>/dev/null || true
     ```
     - Confirm `HEAD` matches the release's target branch and contains every landed commit listed in the release context (`git merge-base --is-ancestor <sha> HEAD`).
     - If Vibe fast-forwarded the target branch via `git update-ref` while a different branch is checked out:
       - Switch with `git checkout <targetBranch>` **only** if `git status --porcelain` is completely clean.
     - **Dirty checkout guard:** Never discard, stash, or overwrite uncommitted working-tree changes, and never silently build a dirty deploy checkout as if it were the clean release commit. If `git status --porcelain` is non-empty (whether already on `<targetBranch>` or prevented from switching to it), stop and call `vibe_submit_deploy_result` with `status: "failed"` and `failureCategory: "configuration"`, listing the dirty files, any version mismatch, and the remediation (commit or move uncommitted work out of the deploy checkout, or point `deployWorkspacePath` at a dedicated clean checkout).
   - **Version alignment & downgrade guards (always required in both modes):** If any check fails, stop and call `vibe_submit_deploy_result` with `status: "failed"` and `failureCategory: "configuration"` reporting the exact versions or diagnostic:
     - **Internal manifest alignment (always required):** All four release manifests (`apps/server/package.json`, `apps/desktop/package.json`, `apps/web/package.json`, and `packages/contracts/package.json`) in the target deploy commit/checkout must report the same non-empty version.
     - **Vibe release-history label vs. explicit package version:** Vibe release-history labels (the `Release version:` line in the release context, whether assigned by the read-only Release Agent or supplied via `ship_release`) are recorded without modifying `package.json`; package manifests are only bumped by release-version commits or CI release workflows. Do **not** fail preflight merely because the Vibe release-history label differs from the deploy commit's `package.json` version. Only require `package.json` to match an expected version when the custom deploy instructions explicitly pin a package version or when the landed commit(s) bumped `package.json` to that version.
     - **Installed-app downgrade guard (local macOS, always required):** Compare the deploy commit/checkout's `package.json` version against the currently installed `/Applications/Solla Code.app` `CFBundleShortVersionString`. Re-installing the **same** semver from a newer clean commit on `<targetBranch>` is normal for Vibe releases, but fail closed if `/Applications/Solla Code.app` is already running a strictly **newer** semver than the target commit (which would silently downgrade or mask a newer local build), if `Info.plist` is missing, unreadable, or lacks `CFBundleShortVersionString` (printing empty output), or if either `package.json` or `Info.plist` contains an invalid semver. (This guard checks only the local macOS `/Applications/Solla Code.app` bundle, not remote Windows SSH peers.)
2. **Check disk headroom:**
   ```bash
   df -h . "${TMPDIR:-/tmp}" /Applications
   ```
   - Desktop staging and packaging require at least ~5 GiB free across the repository, temp staging volume, and `/Applications`.
   - `scripts/build-install-desktop-release.ts` enforces this programmatically across all three volumes (configurable via `T3CODE_MIN_RELEASE_DISK_BYTES`) both at startup (after read-only preflight checks pass) and again before macOS packaging. When a headroom check fails and `automaticStorageCleanupEnabled` is not disabled, it runs progressive release-retention passes against `release/` (`5` → `2` → `1` distinct versions per architecture/format), re-probing disk headroom after each pass that frees space and stopping as soon as headroom is satisfied or no further eligible artifacts exist, while keeping artifacts younger than 24 hours, open files, and the target artifact intact.
   - If disk space is below 5 GiB and `release/` has no retention-eligible artifacts (older than 24 hours beyond the minimum low-disk tier of 1 distinct version per architecture/format) that could recover headroom — or if Step 2 still exits with an `Insufficient free disk space` error after retention — stop and report the storage blocker via `vibe_submit_deploy_result` with `status: "failed"` and `failureCategory: "configuration"` (never `"build"`, since host disk exhaustion is an environmental blocker rather than a code/build failure).
3. **Capture a pre-install log marker:**
   ```bash
   date -u '+%Y-%m-%dT%H:%M:%SZ'
   wc -l release/desktop-release-install.log 2>/dev/null || echo "0"
   ```
   - Remember this UTC timestamp and line count so post-restart verification only inspects lines produced by this deployment.

## 2. Build & Schedule Local Release Install

From the repository root, run the checked-in desktop release installer. Each command below writes the build output to `release/logs/vibe-<first 8 characters of the release ID>-build.log`, then prints its last lines and the exit status. Read the whole file when you need an earlier line, such as a Windows error before the macOS fallback.

**Logs:** put every log you write during this deploy (the build log, a Windows retry, a manual install) in `release/logs/`, never directly in `release/` or in `release/mac/` and `release/win/`. Post-install housekeeping keeps the newest 20 logs there and removes any older than 30 days. The commands write to a file rather than piping through `tee`, so nothing the build leaves running can hold the command open. `release/desktop-release-install.log` is the installer's own log. It stays where it is, and Steps 0, 1, 3 and 4 read it there.

- **Pinned-commit mode** (always use this when the release prompt specifies `Deploy only the pinned commit <pinned-sha>`):

  ```bash
  mkdir -p release/logs
  BUILD_LOG="release/logs/vibe-<first 8 characters of the release ID>-build.log"
  env -u ELECTRON_RUN_AS_NODE \
    T3CODE_DEPLOY_COMMIT=<pinned-sha> \
    T3CODE_REQUIRED_ANCESTOR_COMMITS=<comma-separated-landed-shas> \
    T3CODE_REQUIRE_CLEAN_RELEASE_CHECKOUT=1 \
    T3CODE_FORBID_VERSION_DOWNGRADE=1 \
    node scripts/build-install-desktop-release.ts >"$BUILD_LOG" 2>&1
  build_status=$?
  tail -n 120 "$BUILD_LOG"
  echo "build-install-desktop-release exit status: $build_status"
  ```

  (Omit `T3CODE_REQUIRED_ANCESTOR_COMMITS` if the release context lists no landed commits.)
  When `T3CODE_DEPLOY_COMMIT` is set, the script verifies the commit SHA, every required landed ancestor commit, manifest versions, and the downgrade guard before creating a short-path temporary detached worktree at `<pinned-sha>`, installing frozen dependencies (`--prefer-offline`), building Windows and macOS strictly from that pinned commit while keeping `workspaceRoot` untouched and reusing `release/` and `.solla-cache/desktop-build`, staging the pinned commit's installer script under `release/`, scheduling the guarded install, and removing the temporary worktree automatically.

- **Branch-tip / unpinned mode** (when no pinned commit is specified):
  ```bash
  mkdir -p release/logs
  BUILD_LOG="release/logs/vibe-<first 8 characters of the release ID>-build.log"
  env -u ELECTRON_RUN_AS_NODE T3CODE_REQUIRE_CLEAN_RELEASE_CHECKOUT=1 T3CODE_FORBID_VERSION_DOWNGRADE=1 \
    node scripts/build-install-desktop-release.ts >"$BUILD_LOG" 2>&1
  build_status=$?
  tail -n 120 "$BUILD_LOG"
  echo "build-install-desktop-release exit status: $build_status"
  ```

Only pass `T3CODE_EXPECTED_RELEASE_VERSION=<semver>` (an optional leading `v` is accepted, e.g. `T3CODE_EXPECTED_RELEASE_VERSION=v1.2.3` or `1.2.3`) when the custom deploy instructions explicitly require a specific package version or the landed commit(s) bumped `package.json` to that version. Do **not** pass a Vibe release-history badge as `T3CODE_EXPECTED_RELEASE_VERSION` when `package.json` was not bumped. The script always enforces internal alignment across all four release manifests (`apps/server`, `apps/desktop`, `apps/web`, `packages/contracts`), and `T3CODE_FORBID_VERSION_DOWNGRADE=1` guards the local macOS `/Applications/Solla Code.app` bundle against downgrades (it does not check remote Windows SSH peers; set `T3CODE_WINDOWS_SSH_TARGET=off` to restrict the deploy to macOS).

Notes on what this script does:

- **Optional Windows peer:** Discovers an online Windows SSH peer over Tailscale (or `T3CODE_WINDOWS_SSH_TARGET`), builds and installs the Windows x64 NSIS package over SSH, verifies health, and reuses the compiled build outputs for macOS. If no Windows peer is reachable, it skips Windows cleanly and proceeds with macOS. To force a macOS-only install, set `T3CODE_WINDOWS_SSH_TARGET=off` in the Deploy Agent's custom deploy prompt.
- **macOS build & preflight:** Builds `release/mac/Solla-Code-<version>-<arch>.app` (or `.zip` when `T3CODE_LOCAL_RELEASE_FORMAT=zip`) and runs `apps/desktop/resources/app-update/install-solla-code-update.sh --mode preflight` to verify the bundle and code signature before touching `/Applications/Solla Code.app`.
- **Guarded swap & relaunch:** Spawns the detached installer (`install-solla-code-update.sh --mode install`), which stages and verifies the bundle, closes the running Solla Code process, swaps `/Applications/Solla Code.app`, relaunches with `--auto-resume`, verifies the backend health URL, and rolls back automatically if health checks fail.

Error handling:

- If the exit status is non-zero and the build log has no `Release install scheduled` line, stop immediately and call `vibe_submit_deploy_result` with `status: "failed"`, the exact error output, and:
  - `failureCategory: "configuration"` for preflight guards (insufficient disk headroom, dirty checkout, package/expected version mismatch, or installed-app downgrade guard),
  - `failureCategory: "artifact"` for bundle or code-signature preflight verification failures (`install-solla-code-update.sh --mode preflight`), or
  - `failureCategory: "build"` for compile or packaging failures.
- If the Windows SSH step failed **and** the macOS fallback still printed `Release install scheduled`, note the Windows error before handing off to Step 3 so you report the partial failure accurately after relaunch (use `failureCategory: "build"` if Windows packaging failed, `"rollout"` if SSH transfer/install/relaunch failed, or `"verification"` if Windows post-install health/version checks failed).

## 3. Hand Off Across the App Restart

Once `scripts/build-install-desktop-release.ts` prints `Release install scheduled`:

- Do **not** call `vibe_submit_deploy_result` yet — the detached installer still needs ~10–25 seconds to stage the release bundle, verify signatures, shut down the old Solla Code app, swap `/Applications/Solla Code.app`, and relaunch.
- Wait up to 60 seconds for the scheduled shutdown to interrupt this turn so Vibe resumes you inside the newly launched Solla Code:
  ```bash
  for _ in $(seq 1 30); do sleep 2; done
  ```
- If the wait completes without Solla Code shutting down, the detached installer likely aborted early. Inspect the new lines appended to `release/desktop-release-install.log` after your Step 1 marker and call `vibe_submit_deploy_result` with `status: "failed"`, `failureCategory: "rollout"`, and the exact diagnostic.

## 4. Post-Restart Verification & Report

After Vibe resumes this thread in the newly launched Solla Code:

1. Inspect only the new log lines appended to `release/desktop-release-install.log` after your Step 1 marker:
   ```bash
   tail -n 25 release/desktop-release-install.log
   ```
2. Verify the installed app bundle version matches the deployed commit's `package.json` version (for pinned-commit deploys, read `git show <pinned-sha>:apps/server/package.json` rather than `workspaceRoot`'s `HEAD`, which may have advanced; note also that `package.json` may differ from a Vibe release-history label when no landed commit bumped `package.json`):
   ```bash
   /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' '/Applications/Solla Code.app/Contents/Info.plist'
   ```
3. Call `vibe_submit_deploy_result` exactly once:
   - **Success** (new `Solla Code <version> is healthy at http://127.0.0.1:<port>/` entry present, no rollback, and no remote Windows failure):
     - `status: "succeeded"`
     - `summary`: concise note with the landed commit SHA(s), installed version, target platform(s), and verified health URL.
   - **Failure** (rollback occurred, installer errored, or Windows SSH step failed):
     - `status: "failed"`
     - `failureCategory`: use `"configuration"` for preflight/environment blockers (dirty checkout, package/expected version mismatch, installed-app downgrade guard or unreadable installed version, insufficient host disk space), `"artifact"` for bundle/code-signature preflight verification failures, `"build"` for compile/packaging failures (macOS or Windows), `"rollout"` for detached installer/rollback or Windows SSH install/relaunch failures, and `"verification"` for post-restart macOS or Windows health/version check failures.
     - `summary`: what succeeded vs. what failed.
     - `error`: actionable error citing the relevant lines from `release/desktop-release-install.log` or the build output.
4. End your reply with `AGENT_STOP` on its own line.
