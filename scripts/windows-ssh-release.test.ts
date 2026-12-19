// @effect-diagnostics nodeBuiltinImport:off - reads the checked-in PowerShell helper as a fixture.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";
import {
  RELEASE_SCRATCH_OWNER_FILE,
  WINDOWS_RELEASE_SCRATCH_PREFIX,
} from "@t3tools/shared/releaseRetentionPolicy";

import {
  buildWindowsArtifactArgs,
  buildWindowsInstallCommand,
  buildWindowsScpArgs,
  buildWindowsTarArchiveArgs,
  buildWindowsTarExtractCommand,
  createWindowsReleaseScratchDirectory,
  parseConfiguredWindowsSshTargets,
  parseTailscaleWindowsHosts,
  resolveResourceMonitorPrebuild,
  resolveWindowsLocalCompression,
  resolveWindowsSshDestinations,
  resolveWindowsSshUsers,
  runWindowsThenMacRelease,
} from "./windows-ssh-release.ts";

describe("windows SSH desktop release", () => {
  it("discovers only online Windows peers and prefers stable MagicDNS names", () => {
    const status = JSON.stringify({
      Peer: {
        offline: {
          DNSName: "offline.tailnet.example.",
          OS: "windows",
          Online: false,
          TailscaleIPs: ["100.64.0.2"],
        },
        linux: {
          DNSName: "linux.tailnet.example.",
          OS: "linux",
          Online: true,
          TailscaleIPs: ["100.64.0.3"],
        },
        windows: {
          DNSName: "desktop.tailnet.example.",
          OS: "windows",
          Online: true,
          TailscaleIPs: ["100.64.0.4", "fd7a::4"],
        },
      },
    });

    expect(parseTailscaleWindowsHosts(status)).toEqual(["desktop.tailnet.example", "100.64.0.4"]);
    expect(parseTailscaleWindowsHosts("not-json")).toEqual([]);
  });

  it("supports explicit targets, opt-out, and non-personal username discovery", () => {
    expect(parseConfiguredWindowsSshTargets("dev@win-a, win-b")).toEqual(["dev@win-a", "win-b"]);
    expect(parseConfiguredWindowsSshTargets("off")).toEqual([]);
    expect(
      resolveWindowsSshUsers({
        configuredUser: "release-user",
        fullName: "Ada Lovelace",
        loginUser: "ada.local",
      }),
    ).toEqual(["release-user", "ada.local", "ada"]);
    expect(
      resolveWindowsSshDestinations({
        configuredTargets: ["dev@win-a", "win-b"],
        discoveredHosts: ["ignored"],
        users: ["ada", "release-user"],
      }),
    ).toEqual(["dev@win-a", "ada@win-b", "release-user@win-b"]);
  });

  it("requires both Windows-native and WSL-native payloads in the NSIS build", () => {
    expect(
      buildWindowsArtifactArgs({
        artifactBuildScript: "/repo/scripts/build-desktop-artifact.ts",
        outputDirectory: "/repo/release",
        payloadManifestOut: "/repo/release/.windows-release-abc/windows-payload.json",
        resourceMonitorPrebuild: "/tmp/t3-resource-monitor.exe",
        wslPrebuild: "/tmp/pty.node",
      }),
    ).toEqual([
      "/repo/scripts/build-desktop-artifact.ts",
      "--platform",
      "win",
      "--target",
      "nsis",
      "--arch",
      "x64",
      "--output-dir",
      "/repo/release",
      "--resource-monitor-prebuild",
      "/tmp/t3-resource-monitor.exe",
      "--wsl-prebuild",
      "/tmp/pty.node",
      "--payload-manifest-out",
      "/repo/release/.windows-release-abc/windows-payload.json",
    ]);
  });

  it("passes the build's payload manifest to the guarded installer", () => {
    expect(
      buildWindowsInstallCommand({
        installerName: "Solla-Code-0.1.1015-x64.exe",
        installerSha256: "ab".repeat(32),
        remoteDirectory: "t3code-release-0123456789ab",
        version: "0.1.1015",
      }),
    ).toBe(
      "%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command " +
        "\"& (Join-Path $env:USERPROFILE 't3code-release-0123456789ab/windows-release-install.ps1') " +
        "-InstallerPath (Join-Path $env:USERPROFILE 't3code-release-0123456789ab/Solla-Code-0.1.1015-x64.exe') " +
        "-ExpectedVersion '0.1.1015' " +
        `-ExpectedSha256 '${"ab".repeat(32)}' ` +
        "-PayloadManifestPath (Join-Path $env:USERPROFILE 't3code-release-0123456789ab/windows-payload.json')\"",
    );
    // A quote in a value stays inside its PowerShell literal.
    expect(
      buildWindowsInstallCommand({
        installerName: "a.exe",
        installerSha256: "00",
        remoteDirectory: "r",
        version: "1'; Remove-Item x; '",
      }),
    ).toContain(`-ExpectedVersion '1''; Remove-Item x; ''' `);
  });

  it("finishes Windows before Mac and still schedules Mac after a Windows failure", async () => {
    const calls: string[] = [];
    await runWindowsThenMacRelease({
      windows: async () => {
        calls.push("windows:start", "windows:complete");
        return true;
      },
      mac: async (windowsBuilt) => {
        calls.push(`mac:${String(windowsBuilt)}`);
      },
    });
    expect(calls).toEqual(["windows:start", "windows:complete", "mac:true"]);

    await expect(
      runWindowsThenMacRelease({
        windows: async () => {
          calls.push("windows:failed");
          throw new Error("windows failed");
        },
        onWindowsFailure: (error) => {
          calls.push(`reported:${error instanceof Error ? error.message : String(error)}`);
        },
        mac: async (windowsBuilt) => {
          calls.push(`mac:${String(windowsBuilt)}`);
        },
      }),
    ).rejects.toThrow(
      "Windows release failed, but the macOS release was scheduled: windows failed",
    );
    expect(calls).toEqual([
      "windows:start",
      "windows:complete",
      "mac:true",
      "windows:failed",
      "reported:windows failed",
      "mac:false",
    ]);
  });

  it("reports both release failures after attempting Mac", async () => {
    await expect(
      runWindowsThenMacRelease({
        windows: async () => {
          throw new Error("windows failed");
        },
        mac: async (windowsBuilt) => {
          expect(windowsBuilt).toBe(false);
          throw new Error("mac failed");
        },
      }),
    ).rejects.toThrow(
      "Windows release failed: windows failed\nmacOS release also failed: mac failed",
    );
  });

  // The PowerShell suite also covers the installed-payload comparison: a real
  // install passes, and an installer that leaves the previous build fails.
  it("runs the guarded installer suite: shutdown, installer, readiness and installed payload", ({
    skip,
  }) => {
    const script = NodeURL.fileURLToPath(
      new URL("./windows-release-install.test.ps1", import.meta.url),
    );
    for (const shell of ["powershell.exe", "pwsh"]) {
      const result = NodeChildProcess.spawnSync(
        shell,
        ["-NoProfile", "-NonInteractive", "-File", script],
        { encoding: "utf8", timeout: 30_000 },
      );
      if (result.error && "code" in result.error && result.error.code === "ENOENT") continue;
      if (result.error) throw result.error;
      expect(result.status, result.stderr).toBe(0);
      return;
    }
    skip("PowerShell is unavailable");
  }, 45_000);

  it("keeps the remote installer exact-PID scoped and verifies durable runtime health", () => {
    const installerUrl = new URL("./windows-release-install.ps1", import.meta.url);
    const installer = NodeFS.readFileSync(installerUrl, "utf8");
    expect(installer).toContain("$current.ExecutablePath -eq $appExecutable");
    expect(installer).toContain("Stop-Process -Id ([int]$current.ProcessId) -Force");
    expect(installer).not.toMatch(/Stop-Process\s+-Name|taskkill|pkill/i);
    expect(installer).toContain("--auto-resume");
    expect(installer).toContain("ResponseHeadersRead");
    expect(installer).toContain("Start-Sleep -Seconds 10");
    expect(installer).toContain("$stableDeadline = (Get-Date).AddSeconds(60)");
    // A failed stop or install relaunches what is installed instead of
    // leaving the machine with nothing running.
    expect(installer).toMatch(/\} catch \{\s+Restore-InstalledApp\s+throw\s+\}/);
    expect(installer).toContain("$forcedDeadline = (Get-Date).AddSeconds(60)");
    expect(installer).toContain("$consecutiveStableChecks -lt 6");
    expect(installer).toContain("New-Object -ComObject 'Schedule.Service'");
    expect(installer).toContain("$taskDefinition.Principal.LogonType = 3");
    expect(installer).toContain("-EncodedCommand $encodedLaunchScript");
    expect(installer).toContain("$taskFolder.DeleteTask($taskName, 0)");
    expect(installer).toContain("$explorerSessionIds -notcontains $rootSessionId");
    expect(installer).not.toContain("New-Object -ComObject Shell.Application");
    // The installer wait is bounded and scoped to the installer itself: an
    // unbounded Start-Process -Wait hung a release on an invisible dialog.
    expect(installer).not.toMatch(/Start-Process[^\n]*-Wait/);
    expect(installer).toContain("$installer.WaitForExit($TimeoutSeconds * 1000)");
    // The app quits gracefully first, so it shuts down its WSL backend.
    expect(installer).toMatch(
      /Get-AppWslProcesses\)\s+Request-AppQuit\s+Stop-ExactAppProcesses[\s\S]*?Stop-CapturedProcesses \$wslProcesses\s+Invoke-SilentInstaller/,
    );
    expect(installer).toContain("Start-InteractiveAppTask -Arguments '--solla-quit'");
    // The payload manifest is read before anything stops, and the installed
    // payload is verified, relaunching the app on failure, before the
    // elevation service compiles from the installed files.
    expect(installer).toMatch(
      /\$expectedPayload = @\(Read-PayloadManifest \$PayloadManifestPath\)[\s\S]*?\$previousPayloadHashes = Get-InstalledPayloadHashes[\s\S]*?Request-AppQuit/,
    );
    expect(installer).toMatch(
      /\ntry \{\n {2}if \(-not \(Test-Path -LiteralPath \$appExecutable[\s\S]*?ProductVersion[\s\S]*?\$installedPayload = Assert-InstalledPayload [^\n]*\n\} catch \{\s+Restore-InstalledApp\s+throw\s+\}[\s\S]*?function Sync-SollaElevationService/,
    );
    expect(installer).toContain("Payload = @($installedPayload)");
  });

  it("gives the NSIS uninstall-failure dialog a silent default", () => {
    const include = NodeFS.readFileSync(
      new URL("../apps/desktop/resources/installer.nsh", import.meta.url),
      "utf8",
    );
    // electron-builder calls these in place of its handler, whose MessageBox
    // has no /SD and so blocks a silent update forever.
    expect(include).toContain("!macro customUnInstallCheck\n");
    expect(include).toContain("!macro customUnInstallCheckCurrentUser\n");
    const messageBoxes = include.match(/^\s*MessageBox\b.*$/gm) ?? [];
    expect(messageBoxes.length).toBeGreaterThan(0);
    for (const line of messageBoxes) expect(line).toMatch(/\/SD ID\w+$/);
    expect(include).toContain("SetErrorLevel 2");
    expect(include).toContain("IfErrors 0 +3");
  });

  it("supports fast local compression overrides and batches scp transfers into a single connection", () => {
    expect(resolveWindowsLocalCompression(undefined)).toBe("store");
    expect(resolveWindowsLocalCompression("")).toBe("store");
    expect(resolveWindowsLocalCompression("normal")).toBe("normal");
    expect(resolveWindowsLocalCompression("maximum")).toBe("maximum");
    expect(() => resolveWindowsLocalCompression("fast")).toThrow(/compression is invalid/);

    expect(
      buildWindowsArtifactArgs({
        artifactBuildScript: "/repo/scripts/build-desktop-artifact.ts",
        compression: "store",
        outputDirectory: "/repo/release/win",
        payloadManifestOut: "/repo/release/.tmp/windows-payload.json",
        resourceMonitorPrebuild: "/tmp/t3-resource-monitor.exe",
        wslPrebuild: "/tmp/pty.node",
      }),
    ).toContain("--compression");

    const scpArgs = buildWindowsScpArgs({
      destination: "dev@win-host",
      localPaths: ["/tmp/a.exe", "/tmp/install.ps1", "/tmp/manifest.json"],
      remoteDirectory: "t3code-release-abc",
    });
    expect(scpArgs.slice(-4)).toEqual([
      "/tmp/a.exe",
      "/tmp/install.ps1",
      "/tmp/manifest.json",
      "dev@win-host:t3code-release-abc/",
    ]);

    expect(
      buildWindowsTarArchiveArgs(["/tmp/a.exe", "/repo/scripts/install.ps1", "/tmp/manifest.json"]),
    ).toEqual([
      "-cf",
      "-",
      "-C",
      "/tmp",
      "a.exe",
      "-C",
      "/repo/scripts",
      "install.ps1",
      "-C",
      "/tmp",
      "manifest.json",
    ]);
    expect(buildWindowsTarExtractCommand("t3code-release-abc")).toBe(
      "%SystemRoot%\\System32\\tar.exe -xzf - -C %USERPROFILE%\\t3code-release-abc",
    );

    const installerUrl = new URL("./windows-release-install.ps1", import.meta.url);
    const installer = NodeFS.readFileSync(installerUrl, "utf8");
    expect(installer).toContain("SollaElevationService.cs.sha256");
    expect(installer).toContain("return 'unchanged-running'");
  });

  it("reuses the workspace Windows resource-monitor prebuild for a pinned worktree only when sources match", () => {
    const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "win-prebuild-pinned-"));
    const workspaceRoot = NodePath.join(tempRoot, "workspace");
    const pinnedRoot = NodePath.join(tempRoot, "pinned");
    const writeSources = (root: string, mainRs: string, mtimeSeconds: number) => {
      const files: ReadonlyArray<readonly [string, string]> = [
        ["native/resource-monitor/Cargo.toml", '[package]\nname = "t3-resource-monitor"\n'],
        ["native/resource-monitor/Cargo.lock", "# lock\n"],
        ["native/resource-monitor/src/main.rs", mainRs],
      ];
      for (const [rel, content] of files) {
        const full = NodePath.join(root, rel);
        NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
        NodeFS.writeFileSync(full, content);
        NodeFS.utimesSync(full, mtimeSeconds, mtimeSeconds);
      }
    };

    try {
      const olderTime = 1_767_225_600;
      const prebuildTime = 1_767_312_000;
      const freshCheckoutTime = 1_767_398_400;

      writeSources(workspaceRoot, "fn main() {}\n", olderTime);
      // Freshly checked-out pinned worktree has newer file mtimes but identical content.
      writeSources(pinnedRoot, "fn main() {}\n", freshCheckoutTime);

      const prebuildPath = NodePath.join(
        workspaceRoot,
        "native/resource-monitor/target/x86_64-pc-windows-msvc/release/t3-resource-monitor.exe",
      );
      NodeFS.mkdirSync(NodePath.dirname(prebuildPath), { recursive: true });
      NodeFS.writeFileSync(prebuildPath, "MZ-stub");
      NodeFS.utimesSync(prebuildPath, prebuildTime, prebuildTime);

      expect(resolveResourceMonitorPrebuild(pinnedRoot, workspaceRoot, "")).toBe(
        NodePath.resolve(prebuildPath),
      );

      // Divergent resource-monitor sources between pinned commit and workspace fail closed.
      writeSources(pinnedRoot, 'fn main() { println!("changed"); }\n', freshCheckoutTime);
      expect(() => resolveResourceMonitorPrebuild(pinnedRoot, workspaceRoot, "")).toThrow(
        /pinned commit's native\/resource-monitor sources differ/,
      );

      // Explicit override bypasses source comparison as documented.
      expect(resolveResourceMonitorPrebuild(pinnedRoot, workspaceRoot, prebuildPath)).toBe(
        NodePath.resolve(prebuildPath),
      );

      // Stale workspace prebuild (older than workspace sources) still fails closed.
      writeSources(pinnedRoot, "fn main() {}\n", freshCheckoutTime);
      writeSources(workspaceRoot, "fn main() {}\n", freshCheckoutTime);
      expect(() => resolveResourceMonitorPrebuild(pinnedRoot, workspaceRoot, "")).toThrow(
        /resource-monitor prebuild is older than/,
      );
    } finally {
      NodeFS.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("stamps its release scratch folder with the owning process", () => {
    const releaseDirectory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-scratch-"));
    try {
      const directory = createWindowsReleaseScratchDirectory(releaseDirectory);
      expect(NodePath.dirname(directory)).toBe(releaseDirectory);
      expect(NodePath.basename(directory)).toMatch(/^\.windows-release-[A-Za-z0-9]{6}$/);
      expect(NodePath.basename(directory).startsWith(WINDOWS_RELEASE_SCRATCH_PREFIX)).toBe(true);
      expect(NodeFS.readdirSync(directory)).toEqual([RELEASE_SCRATCH_OWNER_FILE]);
      const owner = JSON.parse(
        NodeFS.readFileSync(NodePath.join(directory, RELEASE_SCRATCH_OWNER_FILE), "utf8"),
      ) as { readonly pid: unknown; readonly startedAt: unknown };
      expect(owner.pid).toBe(process.pid);
      expect(Number.isFinite(Date.parse(String(owner.startedAt)))).toBe(true);
    } finally {
      NodeFS.rmSync(releaseDirectory, { force: true, recursive: true });
    }
  });
});
