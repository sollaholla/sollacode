# Scripts

- `vp run dev` - Starts contracts, server, and web in watch mode.
- `vp run dev --share` - Also publishes the web port over HTTPS on this machine's tailnet. The startup pairing URL is built against the shared origin, and the mapping is removed on exit.
- `vp run dev:server` - Starts just the WebSocket server. The server entrypoint uses Node.js and `@effect/platform-node`; task running uses `vp run`.
- `vp run dev:web` - Starts just the Vite dev server for the web app.
- Dev commands run from a linked **git worktree** default to that worktree's gitignored `.t3`, even when `T3CODE_HOME` is set, storing state in `<worktree>/.t3/userdata`. Pass `--home-dir <path>` to choose another isolated directory explicitly. Submodules are not worktrees and keep the normal precedence.
- From the **main checkout**, dev commands implicitly use `~/.t3/dev`, keeping development state separate from `~/.t3/userdata`. An explicit `--home-dir <path>` stores state under `<path>/userdata`; the base directory remains available for caches, worktrees, and other shared data.
- The server refuses a base directory that is itself the root of a git checkout (it contains `.git`), so a `--home-dir`, `--base-dir` or `T3CODE_HOME` that resolves to a repository fails at startup instead of leaving `userdata/`, `caches/` and `worktrees/` in the working tree. Subdirectories such as `<worktree>/.t3` are fine.
- Web dev commands do not auto-open a browser. Open the one-time pairing URL printed by the server so the first browser navigation is authenticated. Set `T3CODE_NO_BROWSER=0` only when interactive auto-open is intentional.
- Pass dev-runner flags directly after the root task name, for example:
  `vp run dev --home-dir /tmp/t3code-dev`
- `vp run start` - Runs the production server (serves built web app as static files).
- `vp run build` - Builds the application and package workspaces selected by the root `build` script. `@t3tools/web#build`, `t3#build`, and `@t3tools/desktop#build` use `vp run` task caching (bypass with `vp run --no-cache ...`). `@t3tools/web#build` also maintains a content-addressed Brotli-11 asset precompression cache under `.solla-cache/precompress-br` (disable with `T3CODE_PRECOMPRESS_CACHE=0`, override path with `T3CODE_PRECOMPRESS_CACHE_DIR`) and writes `.solla-cache/web-build-manifest.json` so `t3#build` copies only the current build's client assets.
- `vp run typecheck` - Strict TypeScript checks for all packages.
- `vp run test` - Runs workspace tests.
- `vp run --filter @t3tools/web test` - Runs web unit tests and headless Chromium geometry checks. Run `pnpm --filter @t3tools/web exec playwright install chromium --only-shell` once after installing dependencies or updating Playwright. On Linux, add `--with-deps` if the browser's system libraries are missing.
- `node apps/server/scripts/t3-sqlite-state.ts <query|exec> --base-dir <path> ...` - Inspects or seeds an isolated Solla Code SQLite database; writes create a private backup first.
- `vp run dist:desktop:artifact -- --platform <mac|linux|win> --target <target> --arch <arch>` - Builds a desktop artifact for a specific platform/target/arch. Supports `--target dir` for unpacked local app output, `--compression <store|normal|maximum>` (`T3CODE_DESKTOP_COMPRESSION`), `--no-cache` (`T3CODE_DESKTOP_NO_CACHE`), and `--cache-dir <dir>` (`T3CODE_DESKTOP_CACHE_DIR`). By default, local builds reuse content-addressed caches under `.solla-cache/desktop-build` for the `resource-monitor` Rust binary, Apple native speech helper, generated desktop icons, and staged production `node_modules` (keyed on lockfile, manifests, patches, Electron version, and native sources), and skip remote Apple timestamp-server requests (`--timestamp=none`) for unsigned local macOS builds while keeping `--signed` / CI release builds untouched.
- `node scripts/rerun-unassigned-jobs.ts` - Reruns workflow jobs GitHub cancelled without starting, until a runner takes them. Run by `.github/workflows/rerun-unassigned-jobs.yml`; reads `GITHUB_TOKEN`, `GITHUB_REPOSITORY` and `RUN_ID`.
- `node scripts/smoke-packaged-desktop.ts --platform <mac|linux|win> --artifacts <dir> [--skip-desktop]` - Installs the one artifact of that platform in `<dir>`, boots its server, spawns a terminal shell, and (unless skipped) launches the whole app. The release workflow runs it on every build.
- `vp run dist:desktop:dmg` - Builds a shareable macOS `.dmg` into `./release`.
- `vp run dist:desktop:dmg:x64` - Builds an Intel macOS `.dmg`.
- `vp run dist:desktop:linux` - Builds a Linux AppImage into `./release`.
- `vp run dist:desktop:win` - Builds a Windows NSIS installer into `./release`.

### Running desktop builds at the same time

Two desktop builds from one checkout, such as a Mac zip and a Windows installer, can run at once.
Only the first phase writes shared files: `vp run build:desktop` writes `apps/*/dist`. Each build
then copies those into its own temporary stage, applies web client branding inside the stage, and
runs electron-builder from there. `scripts/build-desktop-artifact.ts` takes that phase in turns
using the lock directory `release/.desktop-build.lock`. A second build logs `Waiting for another
build's build phase to finish` and starts once the first logs `Build phase done; shared outputs
released`, usually within a minute; the slow electron-builder phases then overlap. A lock left by a
build that died is taken over automatically: when its process is gone, or after 20 minutes.

- Give concurrent builds different `--output-dir`s. electron-builder writes its own files
  (`builder-debug.yml`, `*-unpacked`) into that folder. The local release flows already do: Mac
  builds go to `release/mac/` and Windows installers to `release/win/`. When
  `automaticStorageCleanupEnabled` is not disabled and retention is anchored to a verified Solla
  Code `release/` root, routine release retention keeps the newest five distinct versions per
  architecture/format and never deletes artifacts younger than 24 hours; low-disk pre-build recovery
  can tighten this progressively to `2` or `1`, as described below. Retention scans direct files in
  `release/` and files under `release/mac/`, `release/win/`, and `release/linux/` plus their 1-level
  child subdirectories; arbitrary subdirectories directly under `release/` are skipped, and installs
  from outside a verified `release/` root stay confined to the artifact directory. A hotfix build
  in a named folder such as `release/mac/<name>/` is ranked with the top-level artifacts of its
  architecture/format, so it is kept while it is among the newest five versions and pruned after
  that; the folder and any logs beside it stay. `.app` bundles are folders, not artifacts: older
  ones are pruned before each local Mac build (see below), never by retention.
- The same post-install pass (and each low-disk recovery pass) also runs release housekeeping on
  the verified `release/` root and reports it as a separate `release housekeeping` JSON line:
  - **Leaked scratch folders.** The Windows release step works in `release/.windows-release-XXXXXX`
    and removes it when it finishes; a release killed mid-run (an app restart or install) leaves it
    behind. A leftover is removed once its newest file is over 24 hours old, no file in it is open,
    and the process named in its `owner.json` stamp is not running (a stamp older than seven days is
    ignored, since its pid may have been reused). Folders holding anything but a few flat files, or
    a link in place of the folder, are reported as kept and never deleted.
  - **Deploy and build logs.** Deploy runs write their logs to `release/logs/`. Those logs, plus
    the older `vibe-<id>-*.log`, `windows-release-*.log` and `mac-release-install-*.log` files left
    directly in `release/`, keep the newest 20; anything older than 30 days goes even within those
    20, and nothing under 24 hours old is removed. `desktop-release-install.log` and its console
    log stay in `release/` and are never pruned.
  - Everything else is left alone: `release/mac/*/` and `release/win/*/` verification folders,
    `history-backup-*`, `audits/`, `parked/`, `tools/`, and `.native-cache/`.
- Source edits saved while a build is in its build phase may or may not ship. Edits saved after it
  logs `Build phase done` never do. Finish editing before you start a build.
- `--skip-build` reuses whatever is in `apps/*/dist` without rebuilding (the release action does
  this for the Mac after a successful Windows build). It still takes the lock while it copies.

### Build & Relaunch Release action

The checked-in **Build & Relaunch Release** project action performs an optional Windows release
before the local macOS release. It discovers online Windows peers from `tailscale status`, probes
them using non-interactive SSH key authentication, then builds the Windows x64 NSIS installer,
copies it over SSH, installs it, and relaunches one interactive-session `--auto-resume` process. The
Windows step must pass installed-version, installed-payload, listener, local HTTP, remote HTTP, and post-settle health
checks before its build can be reused by macOS. If the Windows release fails, the action reports the
failure, continues with a full macOS build and relaunch, then exits unsuccessfully so the Windows
problem remains visible. If no Windows SSH target is reachable, the action reports the skip and
continues with macOS.

The Windows install is bounded so it cannot hang the release. The guarded script first asks the
running app to quit with `--solla-quit` in the signed-in session, so it shuts down its WSL backend,
which can otherwise keep installed files open. Then it force-stops what is left. It gives the silent
installer 10 minutes. If it runs longer, the script stops only the installer's own process tree.
When the installer fails or times out, the error names the processes holding the installed files
open. The SSH step has a 30-minute backstop on top of that. A failure before or during the install
reopens the version that was already installed.

Every build of one version has the same ProductVersion, so the version check cannot tell builds
apart. The Windows build therefore passes `--payload-manifest-out` to `build-desktop-artifact.ts`,
which records SHA-256 hashes of `resources/app.asar`, the unpacked server entry
(`app.asar.unpacked/apps/server/dist/bin.mjs`) and the bundled web `index.html`. The guarded script
gets that manifest as `-PayloadManifestPath` and compares it with the installed files after the
install. A mismatch or missing file fails the release, reopens whatever is installed, and says
whether the previous build was simply left in place. The verified hashes are listed under `Payload`
in the script's final JSON. The manifest format and its validation rules live in
`scripts/lib/windows-payload-manifest.ts`.

An installer built with
`apps/desktop/resources/installer.nsh` never shows the "failed to uninstall old application files"
dialog when run silently. It exits with code 2 instead, because a dialog in the SSH session has no
one to answer it.

For a machine that is not discoverable through Tailscale, set
`T3CODE_WINDOWS_SSH_TARGET=user@host`. Multiple comma-separated targets are tried in order;
`T3CODE_WINDOWS_SSH_USER` supplies a username when targets omit one. Set the target to `off` to
disable Windows discovery explicitly. Local Windows SSH releases default to `--compression store`
(`T3CODE_WINDOWS_LOCAL_COMPRESSION=store|normal|maximum`) for fast packaging over LAN/Tailscale,
upload the installer, guarded script, and payload manifest in a single `scp` batch, and skip
recompiling/restarting `SollaElevationService` when its source hash is unchanged and the service is
already running.

Local macOS installs default to direct `.app` bundle packaging (`--target dir`, staged via APFS
copy-on-write cloning in `install-solla-code-update.sh`) so local releases skip creating and
double-extracting a `.zip` archive; older local `.app` bundles for the same architecture in
`release/mac/` are pruned before each build. Set `T3CODE_LOCAL_RELEASE_FORMAT=zip` to produce the
archived `.zip` instead.

The Windows package always includes both the Windows x64 resource monitor and the Linux x64
`node-pty` payload required by WSL. By default the action uses the checked Windows resource-monitor
build and creates `pty.node` in an isolated Docker container. If Docker is not already available,
the action creates or reuses a dedicated `t3code-release-build` Colima profile without disturbing
the default profile, stops it when finished if the action started it, and retains its image cache to
avoid repeating the download. The verified `pty.node` is also cached below `release/.native-cache`.
`T3CODE_DESKTOP_RESOURCE_MONITOR_PREBUILD` and
`T3CODE_DESKTOP_WSL_PREBUILD` can point at already verified native payloads instead.

Before starting a build (after read-only checkout, package-version, and running-app checks pass,
and again before macOS packaging), the action enforces a 5 GiB free-disk preflight across the
repository, `os.tmpdir()`, and the install target's parent directory. Whenever a headroom check fails
and `automaticStorageCleanupEnabled` is not disabled, it runs progressive best-effort release
retention against `release/` (`5` → `2` → `1` distinct versions per architecture/format, even if
`release/mac/` does not exist yet), re-probing disk headroom after each pass that frees space and
stopping as soon as headroom is satisfied or no further eligible artifacts exist, while keeping the
24-hour age floor, open-file protection, and target artifact intact. Routine post-install cleanup
continues to retain five distinct versions per architecture/format. Set
`T3CODE_MIN_RELEASE_DISK_BYTES` to override the threshold in bytes (or `0` to disable). The action
always verifies internal version alignment across `apps/server/package.json`,
`apps/desktop/package.json`, `apps/web/package.json`, and `packages/contracts/package.json`.
Automated deploys can also enable these opt-in preflight guards:

- `T3CODE_DEPLOY_COMMIT=<commit-sha>`: builds and installs that exact immutable Git commit from a
  short-path temporary detached worktree while leaving the current workspace branch, `HEAD`, and
  uncommitted local changes untouched (reusing the workspace's `release/` outputs, `.solla-cache`,
  and matching native prebuilds, and removing the temporary worktree before launching the detached
  installer). Rejects moving branch/ref names. Set `T3CODE_DEPLOY_WORKTREE_PARENT=<dir>` to override
  the temporary worktree parent directory (defaults to `/tmp` on macOS and `os.tmpdir()` elsewhere).
- `T3CODE_REQUIRED_ANCESTOR_COMMITS=<sha1,sha2>`: verifies every listed commit SHA is an ancestor
  of `T3CODE_DEPLOY_COMMIT` (or `HEAD` when unpinned) before building.
- `T3CODE_REQUIRE_CLEAN_RELEASE_CHECKOUT=1`: refuses dirty working trees (or verifies the isolated
  detached worktree is clean when `T3CODE_DEPLOY_COMMIT` is set).
- `T3CODE_FORBID_VERSION_DOWNGRADE=1`: refuses installing a checkout whose semver is older than
  the local macOS `/Applications/Solla Code.app`. Same-version reinstalls remain allowed, while
  missing, unreadable, or invalid `Info.plist` or `package.json` versions fail closed. This guard
  checks local macOS only, not remote Windows SSH peers.
- `T3CODE_EXPECTED_RELEASE_VERSION=<semver>` (optional leading `v` accepted): requires the checkout
  manifests to match an explicit package version bump. Avoid passing a Vibe release-history badge
  when `package.json` was not bumped.

## Desktop `.dmg` packaging notes

- Default build is unsigned/not notarized for local sharing.
- The DMG build uses `assets/prod/black-macos-1024.png` as the production app icon source.
- Desktop production windows load the bundled UI from `t3code://app/index.html` (not a `127.0.0.1` document URL).

- Desktop packaging includes `apps/server/dist` (the `t3` backend) and starts it on loopback with an auth token for WebSocket/API traffic.
- Your tester can still open it on macOS by right-clicking the app and choosing **Open** on first launch.
- To keep staging files for debugging package contents, run: `vp run dist:desktop:dmg -- --keep-stage`
- To allow code-signing/notarization when configured in CI/secrets, add: `--signed`.
- Signed macOS builds also require `T3CODE_APPLE_TEAM_ID` and
  `T3CODE_MACOS_PROVISIONING_PROFILE`.
- Windows `--signed` uses Azure Trusted Signing and expects:
  `AZURE_TRUSTED_SIGNING_ENDPOINT`, `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`,
  `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`, and `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME`.
- Azure authentication env vars are also required (for example service principal with secret):
  `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`.

## Building the Windows installer from macOS

`vp run dist:desktop:win` works on a macOS host and produces
`release/Solla-Code-<version>-x64.exe` (NSIS, unsigned; the Build & Relaunch Release action writes
it to `release/win/` instead). electron-builder's resource editing is pure
JS on macOS 10.15+, and NSIS uninstaller generation takes its own PE-parsing path there, so **wine is
not needed**. node-pty ships `win32-x64` and `win32-arm64` prebuilds, and `npmRebuild` is off for
Windows, so nothing native is compiled for the app itself.

Two native payloads require separate preparation:

- **The resource monitor** is Rust built for `x86_64-pc-windows-msvc`, which needs the MSVC linker.
  Pass a binary built elsewhere instead of building it here:

  ```
  vp run dist:desktop:artifact -- --platform win --target nsis --arch x64     --resource-monitor-prebuild /path/to/t3-resource-monitor.exe
  ```

  Without it the build fails at the `cargo build` step. With it, the log says
  `Reusing resource-monitor prebuild`.

- **The WSL backend** needs a Linux `pty.node`, which only a Linux host can build. Omitting it is a
  warning, not an error - but the packaged WSL backend will not start. Pass `--wsl-prebuild <path>`
  with the artifact from CI's `build_wsl_node_pty` job to include it.

So a macOS cross-build is a valid smoke artifact and a valid installer for the ordinary Windows
backend. For a release, build on the Windows runner in `release.yml`, where MSVC, the WSL prebuild
handoff and Azure Trusted Signing are all already wired.

The makensis electron-builder runs on macOS crashes or hangs (even past SIGKILL) when an include
path exceeds the Windows `MAX_PATH` of 259 characters. A long checkout path, such as a Vibe
worktree, plus pnpm's long virtual-store folder names can push electron-builder's NSIS templates
over it. A macOS or Linux build for Windows therefore checks the longest template path first and
stops at once with `NsisTemplatePathTooLongError` if it is too long. To fix it, reinstall with
shorter store names (`pnpm install --frozen-lockfile --config.virtual-store-dir-max-length=40`) or
build from a shorter path.

Every build also bounds the electron-builder step: after 90 minutes it is stopped (SIGTERM, then
SIGKILL ten seconds later) and the build fails with `BuildCommandTimedOutError`. Change the limit
with `--builder-timeout-minutes` or `T3CODE_DESKTOP_BUILDER_TIMEOUT_MINUTES`.

## Browser development

`dev` and `dev:web` leave `VITE_HTTP_URL` and `VITE_WS_URL` unset so the browser resolves the backend from `window.location.origin`. Vite proxies `/api`, `/ws`, `/oauth`, and `/.well-known` to the server, allowing the same bundle to work from localhost or a tailnet hostname.

Worktrees derive a preferred port offset from their path. The runner shifts both ports together when either is occupied or the web port is blocked by browsers, so treat the `[dev-runner]` output as authoritative.

### Vibe responsive browser regression

Use a fresh directory under `.t3` and a Chromium installation. Start the isolated app once to migrate its database, stop it, then seed the synthetic projects and restart it.

```bash
mkdir -p .t3/vibe-responsive-local
pnpm exec vp run dev --home-dir .t3/vibe-responsive-local
# After the server is ready, stop it with Ctrl+C before seeding.
node scripts/test-vibe-responsive.mjs .t3/vibe-responsive-local --seed
pnpm exec vp run dev --home-dir .t3/vibe-responsive-local
```

In another terminal, substitute the web port reported by the runner. Use `VIBE_TEST_CHROMIUM` to supply the Chromium executable path if Playwright's Chromium is unavailable. The fixture uses the local provider inventory, which needs a model preset and a provider usage badge. Captures are saved to the fixture's `evidence` directory.

```bash
node scripts/test-vibe-responsive.mjs .t3/vibe-responsive-local http://127.0.0.1:5733
```

## Running multiple dev instances

Set `T3CODE_DEV_INSTANCE` to any value to deterministically shift all dev ports together.

- Default ports: server `13773`, web `5733`
- Shifted ports: `base + offset` (offset is hashed from `T3CODE_DEV_INSTANCE`)
- Example: `T3CODE_DEV_INSTANCE=branch-a vp run dev:desktop`

If you want full control instead of hashing, set `T3CODE_PORT_OFFSET` to a numeric offset.
