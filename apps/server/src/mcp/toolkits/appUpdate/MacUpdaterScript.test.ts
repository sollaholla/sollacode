// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { expect, it } from "@effect/vitest";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";

const updaterScriptPath = NodeURL.fileURLToPath(
  new URL(
    "../../../../../desktop/resources/app-update/install-solla-code-update.sh",
    import.meta.url,
  ),
);

it("relaunches macOS from the installed bundle path, not a name, id, or recycled PID", async () => {
  const script = await NodeFSP.readFile(updaterScriptPath, "utf8");

  expect(script).toContain("launch_solla_code_app");
  expect(script).toContain('/usr/bin/open -n "$app" --args --auto-resume');
  expect(script).toContain("lsregister");
  expect(script).toContain('"$exe" --auto-resume');
  expect(script).toContain("/usr/bin/nohup");
  expect(script).toContain("&!");
  expect(script).toContain('/bin/kill -TERM "$wait_pid"');
  expect(script).toContain('/bin/kill -KILL "$wait_pid"');
  expect(script).toContain('/bin/kill -KILL "$wait_backend_pid"');
  expect(script).toContain('current_desktop_command="$(/bin/ps -p "$wait_pid"');
  expect(script).toContain('current_backend_command="$(/bin/ps -p "$wait_backend_pid"');
  expect(script).not.toContain("tell application id");
  expect(script).not.toContain("open -na");
  expect(script).not.toContain("open -a ");
  expect(script).not.toContain("open -b ");
  expect(script).not.toContain("pgrep");
  expect(script).not.toContain("pkill");
  expect(script.indexOf("storage-maintenance.cjs")).toBeGreaterThan(
    script.indexOf('if [[ "$healthy" -ne 1 ]]'),
  );
  expect(script).toContain('--settings "$settings_path"');
  expect(script).toContain('/usr/bin/open -n "$app" --args --auto-resume "$launch_marker"');
  expect(script).toContain('"$exe" --auto-resume "$launch_marker"');
  // Both launches start from an empty environment, never the agent's.
  expect(script).toContain("local -a clean_env=(/usr/bin/env -i ");
  expect(script).toContain('"${clean_env[@]}" /usr/bin/open -n "$app"');
  expect(script).toMatch(/"\$\{clean_env\[@\]\}" [^\n]*\/usr\/bin\/nohup "\$exe"/);
  const rollback = script.slice(script.indexOf("rollback() {"));
  expect(rollback.indexOf("stop_marked_launch")).toBeGreaterThan(0);
  expect(rollback.indexOf("stop_marked_launch")).toBeLessThan(
    rollback.indexOf('/bin/mv "$backup_app" "$target_app"'),
  );
});

// Stand-ins for the app: each runs with the app executable as argv[0], so `ps`
// shows the command lines the installer sees. A desktop starts one backend and
// on TERM either stops it and quits, or ignores TERM.
const FAKE_DESKTOP = `
( exec -a "$APP_EXE" /bin/zsh "$DIR/backend.zsh" --max-old-space-size=8192 /app.asar/apps/server/dist/bin.mjs --bootstrap-fd 3 ) &
backend=$!
if [[ "$1" == quit ]]; then trap 'kill -TERM $backend; exit 0' TERM; else trap '' TERM; fi
while true; do sleep 0.1; done
`;
const FAKE_BACKEND = `
: > "$DIR/running/$$"
trap 'exit 0' TERM
while true; do sleep 0.1; done
`;
const ROLLBACK_HARNESS = `
set -eu
export DIR="$1" APP_EXE="$1/Solla Code.app/Contents/MacOS/Solla Code"
expected_executable="$APP_EXE"
launch_marker="--solla-update-launch=$(/usr/bin/uuidgen)"
shutdown_grace_seconds=1
source "$DIR/functions.zsh"
desktops=()
cleanup() {
  local pid
  for pid in "\${desktops[@]}" "$DIR"/running/*(N:t); do
    if [[ "$(/bin/ps -p "$pid" -o command= 2>/dev/null)" == "$APP_EXE "* ]]; then
      /bin/kill -KILL "$pid" 2>/dev/null || true
    fi
  done
  return 0
}
trap cleanup EXIT
trap 'exit 1' TERM INT HUP PIPE
# Started from a subshell that exits at once, so launchd reaps them as it does the app.
start() { desktops+=($( ( exec -a "$APP_EXE" /bin/zsh "$DIR/desktop.zsh" "$@" ) >/dev/null 2>&1 & print $! )) }
start quit --auto-resume "$launch_marker"
start ignore --auto-resume "$launch_marker"
start quit --auto-resume "--solla-update-launch=$(/usr/bin/uuidgen)"
start quit --auto-resume
for _ in {1..100}; do
  ready=("$DIR"/running/*(N))
  (( \${#ready} == 4 )) && break
  sleep 0.1
done
state() {
  local pid
  local -a seen
  for pid in "$@"; do /bin/kill -0 "$pid" 2>/dev/null && seen+=(alive) || seen+=(gone); done
  print -r -- "\${seen[*]}"
}
marked=(\${(f)"$(marked_desktop_pids)"})
stopping=(\${(f)"$(backend_pids_of $desktops[1] $desktops[2])"})
keeping=(\${(f)"$(backend_pids_of $desktops[3] $desktops[4])"})
stop_marked_launch
print "marked \${(on)marked} of \${(on)desktops[1,2]}"
print "stopped $(state $desktops[1] $desktops[2] $stopping)"
print "kept $(state $desktops[3] $desktops[4] $keeping)"
`;

it.effect("rolls back by stopping only the launch carrying this invocation's marker", () =>
  Effect.gen(function* () {
    const platform = yield* HostProcessPlatform;
    if (platform !== "darwin") return;

    yield* Effect.promise(async () => {
      const script = await NodeFSP.readFile(updaterScriptPath, "utf8");
      const start = script.indexOf("marked_desktop_pids() {");
      const end = script.indexOf("\n}\n", script.indexOf("stop_marked_launch() {")) + 3;
      const baseDir = await NodeFSP.mkdtemp(
        NodePath.join(NodeOS.tmpdir(), "solla-updater-rollback-"),
      );
      try {
        await NodeFSP.writeFile(NodePath.join(baseDir, "functions.zsh"), script.slice(start, end));
        await NodeFSP.writeFile(NodePath.join(baseDir, "desktop.zsh"), FAKE_DESKTOP);
        await NodeFSP.writeFile(NodePath.join(baseDir, "backend.zsh"), FAKE_BACKEND);
        await NodeFSP.mkdir(NodePath.join(baseDir, "running"));
        const result = NodeChildProcess.spawnSync(
          "/bin/zsh",
          ["-c", ROLLBACK_HARNESS, "harness", baseDir],
          { encoding: "utf8", timeout: 30_000 },
        );

        // The installer's own notes come first; the harness reports last.
        const report = result.stdout.trim().split("\n").slice(-3);
        const [marked, of] = (report[0] ?? "").slice("marked ".length).split(" of ");
        expect(result.status, result.stderr).toBe(0);
        expect(report[0]).toMatch(/^marked \d+ \d+ of \d+ \d+$/);
        expect(marked).toBe(of);
        expect(report.slice(1)).toEqual([
          "stopped gone gone gone gone",
          "kept alive alive alive alive",
        ]);
      } finally {
        await NodeFSP.rm(baseDir, { recursive: true, force: true });
      }
    });
  }),
);

// A backend that listens like the real one. Ports come from the test.
const LISTENING_DESKTOP = `
( exec -a "$APP_EXE" /bin/zsh "$DIR/listening-backend.zsh" "$2" --max-old-space-size=8192 /app.asar/apps/server/dist/bin.mjs --bootstrap-fd 3 ) &
backend=$!
trap 'kill -TERM $backend; exit 0' TERM
while true; do sleep 0.1; done
`;
const LISTENING_BACKEND = `
zmodload zsh/net/tcp
ztcp -l "$1" || exit 3
: > "$DIR/running/$$"
trap 'exit 0' TERM
while true; do sleep 0.1; done
`;
const HEALTH_URL_HARNESS = `
set -eu
export DIR="$1" APP_EXE="$1/Solla Code.app/Contents/MacOS/Solla Code"
expected_executable="$APP_EXE"
launch_marker="--solla-update-launch=$(/usr/bin/uuidgen)"
health_url="http://127.0.0.1:$4/"
source "$DIR/functions.zsh"
print "before $(launch_health_urls)"
desktops=()
trap 'for pid in "\${desktops[@]}"; do /bin/kill -TERM "$pid" 2>/dev/null || true; done' EXIT
start() { desktops+=($( ( exec -a "$APP_EXE" /bin/zsh "$DIR/desktop.zsh" "$@" ) >/dev/null 2>&1 & print $! )) }
start --auto-resume "$2" "$launch_marker"
start --auto-resume "$3" "--solla-update-launch=$(/usr/bin/uuidgen)"
for _ in {1..100}; do
  ready=("$DIR"/running/*(N))
  (( \${#ready} == 2 )) && break
  sleep 0.1
done
print "after $(launch_health_urls)"
`;

it.effect("health-checks the ports the launch listens on, not only the requesting app's", () =>
  Effect.gen(function* () {
    const platform = yield* HostProcessPlatform;
    if (platform !== "darwin") return;

    yield* Effect.promise(async () => {
      const script = await NodeFSP.readFile(updaterScriptPath, "utf8");
      const start = script.indexOf("marked_desktop_pids() {");
      const end = script.indexOf("\n}\n", script.indexOf("launch_health_urls() {")) + 3;
      const freePort = () =>
        new Promise<number>((resolve, reject) => {
          const server = NodeNet.createServer();
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
          });
        });
      const [launchPort, otherPort, requestedPort] = [
        await freePort(),
        await freePort(),
        await freePort(),
      ];
      const baseDir = await NodeFSP.mkdtemp(
        NodePath.join(NodeOS.tmpdir(), "solla-updater-health-"),
      );
      try {
        await NodeFSP.writeFile(NodePath.join(baseDir, "functions.zsh"), script.slice(start, end));
        await NodeFSP.writeFile(NodePath.join(baseDir, "desktop.zsh"), LISTENING_DESKTOP);
        await NodeFSP.writeFile(NodePath.join(baseDir, "listening-backend.zsh"), LISTENING_BACKEND);
        await NodeFSP.mkdir(NodePath.join(baseDir, "running"));
        const result = NodeChildProcess.spawnSync(
          "/bin/zsh",
          [
            "-c",
            HEALTH_URL_HARNESS,
            "harness",
            baseDir,
            String(launchPort),
            String(otherPort),
            String(requestedPort),
          ],
          { encoding: "utf8", timeout: 30_000 },
        );

        expect(result.status, result.stderr).toBe(0);
        // Before the launch listens: the requesting app's URL. After: only the
        // port this launch opened, even though it differs from the request.
        expect(result.stdout.trim().split("\n")).toEqual([
          `before http://127.0.0.1:${requestedPort}/`,
          `after http://127.0.0.1:${launchPort}/`,
        ]);
      } finally {
        await NodeFSP.rm(baseDir, { recursive: true, force: true });
      }
    });
  }),
);

const plist = (version: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>Solla Code</string>
  <key>CFBundleIdentifier</key>
  <string>com.sollacode.app</string>
  <key>CFBundleShortVersionString</key>
  <string>${version}</string>
</dict>
</plist>
`;

async function makeFakeApp(
  path: string,
  version: string,
  options: { readonly signed?: boolean } = {},
): Promise<void> {
  const executable = NodePath.join(path, "Contents", "MacOS", "Solla Code");
  await NodeFSP.mkdir(NodePath.dirname(executable), { recursive: true });
  await NodeFSP.writeFile(NodePath.join(path, "Contents", "Info.plist"), plist(version));
  if (options.signed !== false) {
    await NodeFSP.copyFile("/usr/bin/true", executable);
    await NodeFSP.chmod(executable, 0o755);
    const sign = NodeChildProcess.spawnSync(
      "/usr/bin/codesign",
      ["--force", "--deep", "--sign", "-", path],
      { encoding: "utf8" },
    );
    if (sign.status !== 0) {
      throw new Error(`codesign failed: ${sign.stderr}`);
    }
  } else {
    await NodeFSP.writeFile(executable, "#!/bin/zsh\nexit 0\n");
    await NodeFSP.chmod(executable, 0o755);
  }
}

it.effect("rejects a stale macOS update invocation without targeting the replacement app", () =>
  Effect.gen(function* () {
    const platform = yield* HostProcessPlatform;
    if (platform !== "darwin") return;

    yield* Effect.promise(async () => {
      const script = await NodeFSP.readFile(updaterScriptPath, "utf8");
      expect(script).not.toContain("tell application id");
      expect(script).not.toContain("open -na");
      expect(script).toContain('/bin/kill -TERM "$wait_pid"');

      const baseDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-updater-stale-"));
      try {
        const artifactPath = NodePath.join(baseDir, "Solla Code 2.0.0.app");
        const targetPath = NodePath.join(baseDir, "Solla Code.app");
        const logPath = NodePath.join(baseDir, "update.log");
        await makeFakeApp(artifactPath, "2.0.0");
        await makeFakeApp(targetPath, "1.0.0");

        const result = NodeChildProcess.spawnSync(
          "/bin/zsh",
          [
            updaterScriptPath,
            "--mode",
            "install",
            "--artifact",
            artifactPath,
            "--target",
            targetPath,
            "--wait-pid",
            "999999",
            "--wait-backend-pid",
            "999998",
            "--health-url",
            "http://127.0.0.1:3773/",
            "--log-path",
            logPath,
          ],
          { encoding: "utf8" },
        );

        expect(result.status).toBe(75);
        expect(await NodeFSP.readFile(logPath, "utf8")).toContain(
          "The Solla Code desktop process that requested this update is no longer running.",
        );
        expect(
          await NodeFSP.readFile(NodePath.join(targetPath, "Contents", "Info.plist"), "utf8"),
        ).toContain("<string>1.0.0</string>");
        expect(await NodeFSP.readdir(baseDir)).not.toContain(
          ".Solla Code.app.update-staged-999999",
        );
      } finally {
        await NodeFSP.rm(baseDir, { recursive: true, force: true });
      }
    });
  }),
);

it.effect("rejects unsigned macOS update bundles during preflight", () =>
  Effect.gen(function* () {
    const platform = yield* HostProcessPlatform;
    if (platform !== "darwin") return;

    yield* Effect.promise(async () => {
      const script = await NodeFSP.readFile(updaterScriptPath, "utf8");
      expect(script).toContain("/usr/bin/codesign --verify --deep --strict");
      expect(script).toContain("TeamIdentifier=");

      const baseDir = await NodeFSP.mkdtemp(
        NodePath.join(NodeOS.tmpdir(), "solla-updater-unsigned-"),
      );
      try {
        const unsignedArtifact = NodePath.join(baseDir, "Solla Code Unsigned.app");
        const targetPath = NodePath.join(baseDir, "Solla Code.app");
        await makeFakeApp(unsignedArtifact, "2.0.0", { signed: false });
        await makeFakeApp(targetPath, "1.0.0", { signed: true });

        const result = NodeChildProcess.spawnSync(
          "/bin/zsh",
          [
            updaterScriptPath,
            "--mode",
            "preflight",
            "--artifact",
            unsignedArtifact,
            "--target",
            targetPath,
          ],
          { encoding: "utf8" },
        );

        expect(result.status).toBe(65);
        expect(result.stderr).toContain("failed macOS code signature verification");
      } finally {
        await NodeFSP.rm(baseDir, { recursive: true, force: true });
      }
    });
  }),
);

it.effect(
  "extends macOS health waiting while the replacement reports database startup maintenance",
  () =>
    Effect.gen(function* () {
      const platform = yield* HostProcessPlatform;
      if (platform !== "darwin") return;

      yield* Effect.promise(async () => {
        const script = await NodeFSP.readFile(updaterScriptPath, "utf8");
        const start = script.indexOf("probe_health_url() {");
        const end = script.indexOf("\n}\n", script.indexOf("wait_for_launch_health() {")) + 3;
        let attempts = 0;
        const server = NodeHttp.createServer((_req, res) => {
          attempts += 1;
          if (attempts <= 4) {
            res.writeHead(503, { "x-solla-startup-stage": "running-migrations" });
            res.end("updating");
            return;
          }
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("ok");
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const port = (server.address() as NodeNet.AddressInfo).port;
        const baseDir = await NodeFSP.mkdtemp(
          NodePath.join(NodeOS.tmpdir(), "solla-updater-stage-"),
        );
        try {
          await NodeFSP.writeFile(NodePath.join(baseDir, "health.zsh"), script.slice(start, end));
          const harness = `
set -eu
health_url="http://127.0.0.1:${port}/"
launch_health_urls() { print -r -- "$health_url"; }
source "$1/health.zsh"
wait_for_launch_health 2 8 3 0.05
print "healthy=$healthy"
`;
          const result = await new Promise<{
            readonly status: number | null;
            readonly stdout: string;
            readonly stderr: string;
          }>((resolve, reject) => {
            const child = NodeChildProcess.spawn("/bin/zsh", ["-c", harness, "harness", baseDir], {
              stdio: ["ignore", "pipe", "pipe"],
              signal: AbortSignal.timeout(15_000),
            });
            let stdout = "";
            let stderr = "";
            child.stdout.setEncoding("utf8");
            child.stderr.setEncoding("utf8");
            child.stdout.on("data", (chunk: string) => {
              stdout += chunk;
            });
            child.stderr.on("data", (chunk: string) => {
              stderr += chunk;
            });
            child.on("error", reject);
            child.on("close", (status) => {
              resolve({ status, stdout, stderr });
            });
          });
          expect(result.status, result.stderr).toBe(0);
          expect(result.stdout).toContain("extending health wait");
          expect(result.stdout).toContain("healthy=1");
          expect(attempts).toBe(5);
        } finally {
          await new Promise<void>((resolve) => server.close(() => resolve()));
          await NodeFSP.rm(baseDir, { recursive: true, force: true });
        }
      });
    }),
);
