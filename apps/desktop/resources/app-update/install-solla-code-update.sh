#!/bin/zsh

set -eu

mode=""
artifact=""
target_app=""
wait_pid=""
wait_backend_pid=""
health_url=""
settings_path=""
log_path=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode)
      mode="$2"
      shift 2
      ;;
    --artifact)
      artifact="$2"
      shift 2
      ;;
    --target)
      target_app="$2"
      shift 2
      ;;
    --wait-pid)
      wait_pid="$2"
      shift 2
      ;;
    --wait-backend-pid)
      wait_backend_pid="$2"
      shift 2
      ;;
    --health-url)
      health_url="$2"
      shift 2
      ;;
    --settings-path)
      settings_path="$2"
      shift 2
      ;;
    --log-path)
      log_path="$2"
      shift 2
      ;;
    *)
      print -u2 "Unknown app-update argument: $1"
      exit 64
      ;;
  esac
done

if [[ "$mode" != "preflight" && "$mode" != "install" ]]; then
  print -u2 "--mode must be preflight or install"
  exit 64
fi
if [[ -z "$artifact" || -z "$target_app" ]]; then
  print -u2 "--artifact and --target are required"
  exit 64
fi
if [[ "$mode" == "install" && ( -z "$wait_pid" || -z "$wait_backend_pid" || -z "$health_url" || -z "$log_path" ) ]]; then
  print -u2 "install mode requires --wait-pid, --wait-backend-pid, --health-url, and --log-path"
  exit 64
fi

work_dir="$(mktemp -d /tmp/solla-code-app-update.XXXXXX)"
mount_dir="$work_dir/mount"
extract_dir="$work_dir/extracted"
verified_app="$work_dir/Solla Code.app"
mounted=0

cleanup() {
  if [[ "$mounted" -eq 1 ]]; then
    /usr/bin/hdiutil detach "$mount_dir" >/dev/null 2>&1 || true
  fi
  /bin/rm -rf "$work_dir"
}
trap cleanup EXIT

artifact_kind=""
source_app=""
lower_artifact="${artifact:l}"

if [[ -d "$artifact" && "$lower_artifact" == *.app ]]; then
  artifact_kind="app"
  source_app="$artifact"
elif [[ -f "$artifact" && "$lower_artifact" == *.dmg ]]; then
  artifact_kind="dmg"
  /bin/mkdir "$mount_dir"
  /usr/bin/hdiutil attach "$artifact" -nobrowse -readonly -mountpoint "$mount_dir" >/dev/null
  mounted=1
  source_app="$(/usr/bin/find "$mount_dir" -maxdepth 2 -type d -name 'Solla Code.app' -print -quit)"
elif [[ -f "$artifact" && "$lower_artifact" == *.zip ]]; then
  artifact_kind="zip"
  /bin/mkdir "$extract_dir"
  /usr/bin/ditto -x -k "$artifact" "$extract_dir"
  source_app="$(/usr/bin/find "$extract_dir" -maxdepth 3 -type d -name 'Solla Code.app' -print -quit)"
else
  print -u2 "The macOS update artifact must be a Solla Code .app, .dmg, or .zip."
  exit 65
fi

if [[ -z "$source_app" || ! -d "$source_app" ]]; then
  print -u2 "The update artifact does not contain Solla Code.app."
  exit 65
fi

# An extracted zip is already this script's own copy: rename it instead of
# copying 700MB again. For a .app on APFS, try a copy-on-write clone first
# (~30ms and zero extra bytes) before falling back to ditto.
if [[ "$artifact_kind" == "zip" ]]; then
  /bin/mv "$source_app" "$verified_app"
elif [[ "$artifact_kind" == "app" ]]; then
  if ! /bin/cp -cR "$source_app" "$verified_app" 2>/dev/null; then
    /bin/rm -rf "$verified_app"
    /usr/bin/ditto "$source_app" "$verified_app"
  fi
else
  /usr/bin/ditto "$source_app" "$verified_app"
fi
info_plist="$verified_app/Contents/Info.plist"
app_executable="$verified_app/Contents/MacOS/Solla Code"
if [[ ! -f "$info_plist" || ! -x "$app_executable" ]]; then
  print -u2 "The update artifact does not contain a runnable Solla Code application."
  exit 65
fi

bundle_id="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$info_plist")"
version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$info_plist")"
if [[ "$bundle_id" != "com.sollacode.app" ]]; then
  print -u2 "Unexpected application identifier: $bundle_id"
  exit 65
fi
if [[ -z "$version" ]] || ! print -r -- "$version" | /usr/bin/grep -Eq '^[0-9A-Za-z.+-]+$'; then
  print -u2 "The update artifact has an invalid application version."
  exit 65
fi

if ! /usr/bin/codesign --verify --deep --strict "$verified_app" >/dev/null 2>&1; then
  print -u2 "The update artifact failed macOS code signature verification."
  exit 65
fi
if [[ -d "$target_app" ]]; then
  target_team="$(/usr/bin/codesign -dv "$target_app" 2>&1 | /usr/bin/awk -F= '/^TeamIdentifier=/{print $2; exit}')"
  if [[ -n "$target_team" && "$target_team" != "not set" ]]; then
    candidate_team="$(/usr/bin/codesign -dv "$verified_app" 2>&1 | /usr/bin/awk -F= '/^TeamIdentifier=/{print $2; exit}')"
    if [[ -z "$candidate_team" || "$candidate_team" == "not set" || "$candidate_team" != "$target_team" ]]; then
      print -u2 "The update artifact code signature team identifier does not match the running Solla Code application."
      exit 65
    fi
  fi
fi

if [[ "$mode" == "preflight" ]]; then
  /usr/bin/printf '{"platform":"darwin","artifactKind":"%s","version":"%s","productName":"Solla Code"}\n' "$artifact_kind" "$version"
  exit 0
fi

exec >> "$log_path" 2>&1
print "$(/bin/date -u '+%Y-%m-%dT%H:%M:%SZ') Installing Solla Code $version from $artifact"

if [[ "$wait_pid" != <-> || "$wait_pid" -le 1 ]]; then
  print -u2 "The desktop process identifier is invalid."
  exit 64
fi
if [[ "$wait_backend_pid" != <-> || "$wait_backend_pid" -le 1 ]]; then
  print -u2 "The desktop backend process identifier is invalid."
  exit 64
fi
if [[ ! -d "$target_app" || "${target_app:l}" != *.app ]]; then
  print -u2 "The running Solla Code application target is invalid: $target_app"
  exit 65
fi

artifact_real="${artifact:A}"
target_real="${target_app:A}"
if [[ "$artifact_real" == "$target_real" ]]; then
  print -u2 "Refusing to replace the running app from the same app directory."
  exit 65
fi

# Bind this installer invocation to the exact desktop/backend process pair
# that scheduled it. Bundle identifiers survive an app replacement, while
# process identifiers do not; quitting by bundle id lets a stale retry close
# the newly installed app. A replay with dead or reused PIDs must fail before
# staging or signaling anything.
expected_executable="$target_real/Contents/MacOS/Solla Code"
desktop_command="$(/bin/ps -p "$wait_pid" -o command= 2>/dev/null || true)"
if [[ -z "$desktop_command" || "$desktop_command" != "$expected_executable"* ]]; then
  print -u2 "The Solla Code desktop process that requested this update is no longer running."
  exit 75
fi
backend_parent="$(/bin/ps -p "$wait_backend_pid" -o ppid= 2>/dev/null | /usr/bin/tr -d '[:space:]' || true)"
backend_command="$(/bin/ps -p "$wait_backend_pid" -o command= 2>/dev/null || true)"
if [[ "$backend_parent" != "$wait_pid" || "$backend_command" != "$expected_executable"* || "$backend_command" != *"apps/server/dist/bin.mjs"* ]]; then
  print -u2 "The Solla Code backend process that requested this update is no longer running."
  exit 75
fi

target_parent="${target_app:h}"
target_name="${target_app:t}"
staged_app="$target_parent/.${target_name}.update-staged-$wait_pid"
backup_app="$target_parent/.${target_name}.update-backup-$wait_pid"
shutdown_grace_seconds=15
if [[ -e "$staged_app" || -e "$backup_app" ]]; then
  print -u2 "A previous Solla Code update staging path still exists."
  exit 73
fi

# The verified copy is ours and /tmp shares the volume with /Applications on
# APFS, so this is a rename; across volumes mv copies.
/bin/mv "$verified_app" "$staged_app"

# Give the MCP response time to flush before closing the process that served it.
/bin/sleep 3
if ! /bin/kill -TERM "$wait_pid" >/dev/null 2>&1; then
  print -u2 "The Solla Code desktop process ended before it could be closed for the update."
  /bin/rm -rf "$staged_app"
  exit 75
fi

for (( attempt = 0; attempt < shutdown_grace_seconds; attempt++ )); do
  if ! /bin/kill -0 "$wait_pid" >/dev/null 2>&1; then
    break
  fi
  /bin/sleep 1
done
if /bin/kill -0 "$wait_pid" >/dev/null 2>&1; then
  # A provider drain can stall forever. Revalidate the exact captured process
  # immediately before escalating so a recycled PID can never be targeted.
  current_desktop_command="$(/bin/ps -p "$wait_pid" -o command= 2>/dev/null || true)"
  if [[ -z "$current_desktop_command" || "$current_desktop_command" != "$expected_executable"* ]]; then
    print -u2 "The Solla Code desktop process changed while the update was waiting; the installed app was not changed."
    /bin/rm -rf "$staged_app"
    exit 75
  fi
  print "Solla Code did not finish its graceful shutdown within ${shutdown_grace_seconds}s; stopping the verified desktop PID."
  /bin/kill -KILL "$wait_pid"
  for (( attempt = 0; attempt < shutdown_grace_seconds; attempt++ )); do
    if ! /bin/kill -0 "$wait_pid" >/dev/null 2>&1; then
      break
    fi
    /bin/sleep 1
  done
  if /bin/kill -0 "$wait_pid" >/dev/null 2>&1; then
    print -u2 "The verified Solla Code desktop process could not be stopped; the installed app was not changed."
    /bin/rm -rf "$staged_app"
    exit 75
  fi
fi

# Do not accept a health response from the backend that served the update
# request. The replacement must own the listener before the installer succeeds.
for (( attempt = 0; attempt < shutdown_grace_seconds; attempt++ )); do
  if ! /bin/kill -0 "$wait_backend_pid" >/dev/null 2>&1; then
    break
  fi
  /bin/sleep 1
done
if /bin/kill -0 "$wait_backend_pid" >/dev/null 2>&1; then
  current_backend_command="$(/bin/ps -p "$wait_backend_pid" -o command= 2>/dev/null || true)"
  if [[ -z "$current_backend_command" || "$current_backend_command" != "$expected_executable"* || "$current_backend_command" != *"apps/server/dist/bin.mjs"* ]]; then
    print -u2 "The Solla Code backend process changed while the update was waiting; the installed app was not changed."
    /bin/rm -rf "$staged_app"
    exit 75
  fi
  print "The old backend remained after its verified desktop owner exited; stopping that exact backend PID."
  /bin/kill -KILL "$wait_backend_pid"
  for (( attempt = 0; attempt < shutdown_grace_seconds; attempt++ )); do
    if ! /bin/kill -0 "$wait_backend_pid" >/dev/null 2>&1; then
      break
    fi
    /bin/sleep 1
  done
  if /bin/kill -0 "$wait_backend_pid" >/dev/null 2>&1; then
    print -u2 "The verified Solla Code backend process could not be stopped; the installed app was not changed."
    /bin/rm -rf "$staged_app"
    exit 75
  fi
fi

/bin/mv "$target_app" "$backup_app"
if ! /bin/mv "$staged_app" "$target_app"; then
  /bin/mv "$backup_app" "$target_app"
  exit 74
fi

# Launch the bundle at this filesystem path. Never a bundle id, never a process
# name, never a PID captured before replacement: macOS reuses PIDs and Launch
# Services can keep a stale registration for com.sollacode.app after an in-place
# swap. Targeting either one starts a second Solla Code and the installer fights
# it in a restart loop. The only processes this script may signal are $wait_pid,
# verified above as the pre-update desktop executable, and on rollback the
# launch carrying $launch_marker with the backends it started.
#
# The marker is minted per invocation, so no other process can carry it.
launch_marker="--solla-update-launch=$(/usr/bin/uuidgen)"

launch_solla_code_app() {
  local app="$1"
  local exe="$app/Contents/MacOS/Solla Code"
  if [[ ! -x "$exe" ]]; then
    return 1
  fi
  local lsregister="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
  if [[ -x "$lsregister" ]]; then
    "$lsregister" -f "$app" >/dev/null 2>&1 || true
  fi
  # Start it the way the Dock would, with none of this script's environment.
  # `open -n` hands the caller's environment to the new app, and this script
  # usually runs under an agent: its Claude account folder, session id and
  # socket became the relaunched app's own, which broke that account for
  # every chat (2026-12-08). Launch Services fills in TMPDIR and SHELL.
  local -a clean_env=(/usr/bin/env -i "HOME=$HOME" "USER=${USER:-}" "LOGNAME=${LOGNAME:-}"
    "PATH=/usr/bin:/bin:/usr/sbin:/sbin")
  [[ -n "${LANG:-}" ]] && clean_env+=("LANG=$LANG")
  # Path as the thing to open, not `-a` / `-b`. Those look up a name or id.
  if "${clean_env[@]}" /usr/bin/open -n "$app" --args --auto-resume "$launch_marker"; then
    return 0
  fi
  print "open failed for $app; launching the installed executable directly"
  # Disown immediately: this installer exits after the health check, and a
  # child of the script would otherwise die with it.
  "${clean_env[@]}" "TMPDIR=${TMPDIR:-/tmp/}" "SHELL=${SHELL:-/bin/zsh}" /usr/bin/nohup "$exe" --auto-resume "$launch_marker" >/dev/null 2>&1 &!
  return 0
}

# Desktop processes this invocation launched, found by the marker on their command line.
marked_desktop_pids() {
  local pid command
  /bin/ps -axo pid=,command= 2>/dev/null | while read -r pid command; do
    if [[ "$command" == "$expected_executable "* && " $command " == *" $launch_marker "* ]]; then
      print -r -- "$pid"
    fi
  done
}

# Backends started by any of the given desktop processes.
backend_pids_of() {
  local -a parents=("$@")
  local pid ppid command
  /bin/ps -axo pid=,ppid=,command= 2>/dev/null | while read -r pid ppid command; do
    if (( ${parents[(Ie)$ppid]} )) && [[ "$command" == "$expected_executable "* && "$command" == *"apps/server/dist/bin.mjs"* ]]; then
      print -r -- "$pid"
    fi
  done
}

# URLs to health-check this launch on: one per TCP port its backends listen on,
# or the requesting app's URL until a listener shows up. The update need not
# reuse the requesting app's port. After a crash the previous backend can hold
# the preferred port for a moment, so the relaunched app runs on the next one
# and passes that URL; the update then opens the freed preferred port, and
# polling the passed URL alone rolled back a healthy install (0.1.776).
launch_health_urls() {
  local -a desktops backends urls
  local pid line port
  desktops=(${(f)"$(marked_desktop_pids)"})
  if (( ${#desktops} )); then
    backends=(${(f)"$(backend_pids_of "${desktops[@]}")"})
    for pid in "${backends[@]}"; do
      for line in ${(f)"$(/usr/sbin/lsof -nP -a -p "$pid" -iTCP -sTCP:LISTEN -Fn 2>/dev/null)"}; do
        [[ "$line" == n* ]] || continue
        port="${line##*:}"
        [[ "$port" == <-> ]] && urls+=("http://127.0.0.1:$port/")
      done
    done
  fi
  (( ${#urls} )) || urls=("$health_url")
  print -rl -- "${(u)urls[@]}"
}

# A launch that failed its health check can still be running and restarting its
# backend. Left alone it fights the restored app for the listener forever, so
# stop it, then any backend it left behind, before the previous app starts.
stop_marked_launch() {
  local -a desktops backends
  local pid command attempt
  desktops=(${(f)"$(marked_desktop_pids)"})
  (( ${#desktops} )) || return 0
  backends=(${(f)"$(backend_pids_of "${desktops[@]}")"})
  for pid in "${desktops[@]}"; do
    /bin/kill -TERM "$pid" >/dev/null 2>&1 || true
  done
  for (( attempt = 0; attempt < shutdown_grace_seconds; attempt++ )); do
    desktops=(${(f)"$(marked_desktop_pids)"})
    (( ${#desktops} )) || break
    /bin/sleep 1
  done
  if (( ${#desktops} )); then
    print "The launch that failed its health check did not quit within ${shutdown_grace_seconds}s; stopping its marked desktop PIDs."
    backends+=(${(f)"$(backend_pids_of "${desktops[@]}")"})
    for pid in "${desktops[@]}"; do
      /bin/kill -KILL "$pid" >/dev/null 2>&1 || true
    done
  fi
  for pid in "${backends[@]}"; do
    for (( attempt = 0; attempt < shutdown_grace_seconds; attempt++ )); do
      /bin/kill -0 "$pid" >/dev/null 2>&1 || break
      /bin/sleep 1
    done
    command="$(/bin/ps -p "$pid" -o command= 2>/dev/null || true)"
    if [[ "$command" == "$expected_executable "* && "$command" == *"apps/server/dist/bin.mjs"* ]]; then
      print "A backend from the failed launch outlived its desktop; stopping that exact backend PID."
      /bin/kill -KILL "$pid" >/dev/null 2>&1 || true
    fi
  done
}

rollback() {
  print -u2 "The updated app did not become healthy; restoring the previous app."
  stop_marked_launch
  /bin/rm -rf "$target_app"
  /bin/mv "$backup_app" "$target_app"
  launch_solla_code_app "$target_app" || true
}

probe_health_url() {
  local url="$1"
  local headers status_code stage line lower
  headers="$(/usr/bin/curl --silent --show-error --max-time 2 --dump-header - --output /dev/null "$url" 2>/dev/null || true)"
  if [[ -z "$headers" ]]; then
    print -r -- "0|"
    return 0
  fi
  status_code=""
  stage=""
  for line in ${(f)headers}; do
    line="${line%$'\r'}"
    if [[ "$line" == HTTP/* ]]; then
      status_code="${${(z)line}[2]}"
      stage=""
    else
      lower="${line:l}"
      if [[ "$lower" == x-solla-startup-stage:* ]]; then
        stage="${line#*:}"
        stage="${stage#"${stage%%[![:space:]]*}"}"
        stage="${stage%"${stage##*[![:space:]]}"}"
      fi
    fi
  done
  [[ "$status_code" == <-> ]] || status_code="0"
  print -r -- "${status_code}|${stage}"
}

wait_for_launch_health() {
  local base_seconds="${1:-120}"
  local max_seconds="${2:-600}"
  local grace_seconds="${3:-60}"
  local sleep_seconds="${4:-1}"
  local elapsed=0
  local deadline="$base_seconds"
  local url probe status_code stage extended logged_stage=""
  healthy=0
  while (( elapsed < deadline )); do
    for url in ${(f)"$(launch_health_urls)"}; do
      probe="$(probe_health_url "$url")"
      status_code="${probe%%|*}"
      stage="${probe#*|}"
      if (( status_code >= 200 && status_code < 300 )); then
        healthy=1
        health_url="$url"
        return 0
      fi
      if [[ "$status_code" == "503" && ( "$stage" == "compacting-database" || "$stage" == "running-migrations" ) ]]; then
        if [[ "$logged_stage" != "$stage" ]]; then
          print "Solla Code is still starting ($stage); extending health wait."
          logged_stage="$stage"
        fi
        (( extended = elapsed + grace_seconds ))
        (( extended > max_seconds )) && extended="$max_seconds"
        (( extended > deadline )) && deadline="$extended"
      fi
    done
    /bin/sleep "$sleep_seconds"
    (( elapsed += 1 ))
  done
  return 1
}

if ! launch_solla_code_app "$target_app"; then
  rollback
  exit 70
fi

healthy=0
wait_for_launch_health 120 600 60 1 || true
if [[ "$healthy" -ne 1 ]]; then
  rollback
  exit 70
fi

/bin/rm -rf "$backup_app"
print "$(/bin/date -u '+%Y-%m-%dT%H:%M:%SZ') Solla Code $version is healthy at $health_url"

# Only retire older packages after the installed app passes its health check.
maintenance="$target_app/Contents/Resources/app.asar/apps/desktop/dist-electron/storage-maintenance.cjs"
if [[ -f "$target_app/Contents/Resources/app.asar" ]]; then
  if [[ "$artifact_kind" == "app" && "${artifact_real:h:t}" == "mac" && "${artifact_real:h:h:t}" == "release" ]]; then
    maintenance_args=(--release-root "${artifact_real:h:h}")
  else
    maintenance_args=(--artifact "$artifact")
  fi
  if [[ -n "$settings_path" ]]; then
    maintenance_args+=(--settings "$settings_path")
  fi
  ELECTRON_RUN_AS_NODE=1 "$target_app/Contents/MacOS/Solla Code" "$maintenance" "${maintenance_args[@]}" || true
fi
