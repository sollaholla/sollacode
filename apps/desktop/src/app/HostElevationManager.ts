// @effect-diagnostics nodeBuiltinImport:off - Interacts with platform OS helpers (Windows named pipes, sc.exe, csc.exe, macOS osascript/security PTY).
// @effect-diagnostics globalTimers:off globalDate:off - The host-owned preference expires by wall time, including time spent asleep.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { HOST_APPROVAL_PROMPT_IMAGE_MAX_BASE64_LENGTH } from "@t3tools/contracts";
import type {
  DesktopHostElevationApplyInput,
  DesktopHostElevationApplyResult,
  DesktopHostElevationDetectedPrompt,
  DesktopHostElevationServiceState,
  DesktopHostElevationStatus,
} from "@t3tools/contracts";

export const WINDOWS_ELEVATION_SERVICE_NAME = "SollaElevationService";
export const WINDOWS_ELEVATION_PIPE_PATH = String.raw`\\.\pipe\solla-elevation-v1`;
export const WINDOWS_ELEVATION_CONFIG_FILENAME = "authorized-client.json";
export const WINDOWS_ELEVATION_PIPE_TOKEN_FILENAME = "windows-elevation-pipe-token";

const WINDOWS_PIPE_AUTH_TOKEN_PATTERN = /^[0-9a-f]{64}$/;
let activeWindowsElevationUserDataDir: string | null = null;
let cachedWindowsPipeAuthToken: { readonly dir: string; readonly token: string } | null = null;

/**
 * Registers the desktop `userData` directory used to locate the owner-only
 * Windows elevation pipe authentication token without storing secrets in `process.env`.
 */
export function setWindowsElevationUserDataDir(userDataDir: string): void {
  const trimmed = userDataDir.trim();
  if (!trimmed) return;
  if (activeWindowsElevationUserDataDir !== trimmed) {
    activeWindowsElevationUserDataDir = trimmed;
    if (cachedWindowsPipeAuthToken && cachedWindowsPipeAuthToken.dir !== trimmed) {
      cachedWindowsPipeAuthToken = null;
    }
  }
}

export function resolveWindowsElevationPipeTokenPath(userDataDir: string): string {
  return NodePath.join(userDataDir, WINDOWS_ELEVATION_PIPE_TOKEN_FILENAME);
}

/**
 * Loads the persisted 256-bit hex authentication token required by
 * `SollaElevationService` alongside kernel caller-executable verification.
 */
export async function getWindowsElevationPipeAuthToken(
  userDataDir = activeWindowsElevationUserDataDir ?? "",
): Promise<string | null> {
  const trimmedDir = userDataDir.trim();
  if (!trimmedDir) return null;
  if (cachedWindowsPipeAuthToken?.dir === trimmedDir) {
    return cachedWindowsPipeAuthToken.token;
  }
  try {
    const raw = await NodeFS.promises.readFile(
      resolveWindowsElevationPipeTokenPath(trimmedDir),
      "utf8",
    );
    const token = raw.trim();
    if (!WINDOWS_PIPE_AUTH_TOKEN_PATTERN.test(token)) return null;
    cachedWindowsPipeAuthToken = { dir: trimmedDir, token };
    return token;
  } catch {
    return null;
  }
}

/**
 * Distinguishes login keychain, authentication, and system permission windows
 * without requesting any additional macOS privacy permissions.
 */
export const MACOS_AUTH_WINDOW_PROBE_SCRIPT = String.raw`
ObjC.import("CoreGraphics");
ObjC.import("Foundation");

function loginKeychainLocked() {
  try {
    ObjC.import("Security");
    var keychain = Ref();
    var status = Ref();
    var path = ObjC.unwrap($.NSHomeDirectory()) + "/Library/Keychains/login.keychain-db";
    if ($.SecKeychainOpen(path, keychain) !== 0) return null;
    if ($.SecKeychainGetStatus(keychain[0], status) !== 0) return null;
    return (status[0] & 1) === 0; // kSecUnlockStateStatus
  } catch (_) {
    return null;
  }
}

var raw = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0);
var windows = ObjC.castRefToObject(raw);
var found = null;
if (windows) {
  var count = windows.count;
  for (var i = 0; i < count; i += 1) {
    var entry = windows.objectAtIndex(i);
    var ownerObj = entry.objectForKey("kCGWindowOwnerName");
    var owner = ownerObj ? String(ObjC.unwrap(ownerObj)) : "";
    if (owner !== "SecurityAgent" && owner !== "coreautha" && owner !== "UserNotificationCenter") {
      continue;
    }
    var layerObj = entry.objectForKey("kCGWindowLayer");
    var layer = layerObj ? Number(ObjC.unwrap(layerObj)) : 0;
    var bounds = entry.objectForKey("kCGWindowBounds");
    var width = bounds ? Number(ObjC.unwrap(bounds.objectForKey("Width"))) : 0;
    var height = bounds ? Number(ObjC.unwrap(bounds.objectForKey("Height"))) : 0;
    if (width < 120 || height < 80) continue;
    var titleObj = entry.objectForKey("kCGWindowName");
    var windowIdObj = entry.objectForKey("kCGWindowNumber");
    var pidObj = entry.objectForKey("kCGWindowOwnerPID");
    found = {
      owner: owner,
      title: titleObj ? String(ObjC.unwrap(titleObj)) : "",
      windowNumber: windowIdObj ? Number(ObjC.unwrap(windowIdObj)) : 0,
      pid: pidObj ? Number(ObjC.unwrap(pidObj)) : 0,
      layer: layer,
      loginKeychainLocked: owner === "SecurityAgent" ? loginKeychainLocked() : null
    };
    break;
  }
}
JSON.stringify(found);
`;

export interface MacosDetectedAuthWindow {
  readonly owner: string;
  readonly title: string;
  readonly windowNumber: number;
  /** The process drawing the dialog, for pressing its buttons. */
  readonly pid?: number;
  readonly layer?: number;
  readonly loginKeychainLocked?: boolean;
}

export function buildMacosDetectedPrompt(
  window: MacosDetectedAuthWindow,
): DesktopHostElevationDetectedPrompt {
  const detailTitle = window.title.trim();
  const promptId = `macos-auth-${window.owner.toLowerCase()}-${window.windowNumber}`;
  if (window.owner === "UserNotificationCenter") {
    return {
      promptId,
      kind: "macos-os-auth",
      inputMode: "local-only",
      macosPrivacyPrompt: true,
      title: detailTitle || "macOS permission request",
      message:
        "Check the system dialog on the Mac. For a Files and Folders request, choose Allow or Don’t Allow there.",
    };
  }
  if (
    window.owner === "SecurityAgent" &&
    (window.loginKeychainLocked === true ||
      /\b(?:keychain|codesign|productsign)\b/i.test(detailTitle))
  ) {
    return {
      promptId,
      kind: "macos-keychain",
      inputMode: "local-only",
      title: "macOS login keychain",
      message:
        "A signing or keychain prompt is open on the Mac. Unlock the login keychain if it is locked, or answer the system dialog on the Mac.",
      ...(detailTitle ? { appName: detailTitle } : {}),
      canUnlockKeychainFallback: true,
    };
  }
  return {
    promptId,
    kind: "macos-os-auth",
    inputMode: "local-only",
    title: detailTitle || "macOS authentication request",
    message: "macOS is asking for authentication. Answer the system dialog on the Mac.",
    appName: detailTitle || window.owner,
  };
}

export function parseMacosAuthWindowProbeOutput(stdout: string): MacosDetectedAuthWindow | null {
  const trimmed = stdout.trim();
  if (!trimmed || trimmed === "null") return null;
  try {
    const parsed = JSON.parse(trimmed) as Partial<MacosDetectedAuthWindow> | null;
    if (
      !parsed ||
      (parsed.owner !== "SecurityAgent" &&
        parsed.owner !== "coreautha" &&
        parsed.owner !== "UserNotificationCenter") ||
      typeof parsed.windowNumber !== "number" ||
      !Number.isSafeInteger(parsed.windowNumber) ||
      parsed.windowNumber <= 0
    ) {
      return null;
    }
    return {
      owner: parsed.owner,
      title: typeof parsed.title === "string" ? parsed.title : "",
      windowNumber: parsed.windowNumber,
      ...(typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0
        ? { pid: parsed.pid }
        : {}),
      ...(typeof parsed.layer === "number" ? { layer: parsed.layer } : {}),
      ...(typeof parsed.loginKeychainLocked === "boolean"
        ? { loginKeychainLocked: parsed.loginKeychainLocked }
        : {}),
    };
  } catch {
    return null;
  }
}

export function parseWindowsScQueryState(stdout: string): DesktopHostElevationServiceState {
  if (/STATE\s*:\s*4\s+RUNNING/i.test(stdout)) return "running";
  if (/STATE\s*:\s*[123567]\s+/i.test(stdout)) return "stopped";
  return "not-installed";
}

export function defaultMacosLoginKeychainPath(homeDir = NodeOS.homedir()): string {
  return NodePath.join(homeDir, "Library", "Keychains", "login.keychain-db");
}

function runCommandWithTimeout(
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly timeoutMs?: number;
    readonly stdin?: string;
    readonly windowsHide?: boolean;
  } = {},
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(command, [...args], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: options.windowsHide ?? true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr });
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore kill error on already exited child.
      }
      finish(124);
    }, options.timeoutMs ?? 5_000);

    child.stdout.on("data", (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    child.once("error", (error) => {
      stderr += error.message;
      finish(1);
    });
    child.once("exit", (code) => {
      finish(code ?? 1);
    });
    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

/**
 * Unlocks the macOS login keychain without ever placing the password in argv
 * (which would expose it in `ps`). Uses Python's `pty` stdlib module to feed
 * the password directly to `/usr/bin/security unlock-keychain`'s TTY prompt.
 */
export async function unlockMacosLoginKeychain(
  password: string,
  keychainPath = defaultMacosLoginKeychainPath(),
): Promise<DesktopHostElevationApplyResult> {
  if (!password) {
    return { applied: false, detail: "A password is required to unlock the login keychain." };
  }
  const pythonScript = [
    "import os, pty, select, subprocess, sys, time",
    "pw = sys.stdin.read()",
    "keychain = sys.argv[1]",
    "master, slave = pty.openpty()",
    "proc = subprocess.Popen(['/usr/bin/security', 'unlock-keychain', keychain], stdin=slave, stdout=slave, stderr=slave, close_fds=True)",
    "os.close(slave)",
    "sent = False",
    "deadline = time.time() + 8.0",
    "while time.time() < deadline:",
    "    if proc.poll() is not None:",
    "        break",
    "    r, _, _ = select.select([master], [], [], 0.2)",
    "    if r:",
    "        try:",
    "            chunk = os.read(master, 4096)",
    "        except OSError:",
    "            break",
    "        if not sent and b'password' in chunk.lower():",
    "            os.write(master, (pw + '\\n').encode('utf-8'))",
    "            sent = True",
    "    elif not sent:",
    "        os.write(master, (pw + '\\n').encode('utf-8'))",
    "        sent = True",
    "os.close(master)",
    "code = proc.wait(timeout=5)",
    "sys.exit(code)",
  ].join("\n");

  const result = await runCommandWithTimeout(
    "/usr/bin/python3",
    ["-c", pythonScript, keychainPath],
    {
      stdin: password,
      timeoutMs: 12_000,
    },
  );
  if (result.exitCode === 0) {
    return { applied: true, detail: "macOS login keychain unlocked." };
  }
  return {
    applied: false,
    detail:
      "Could not unlock the macOS login keychain. Check your Mac login password and try again.",
  };
}

export interface WindowsSecureDesktopCaptureOptions {
  readonly bounds?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly maxWidth?: number;
  readonly jpegQuality?: number;
}

export type WindowsSecureDesktopCaptureResult =
  | {
      readonly active: true;
      readonly width: number;
      readonly height: number;
      readonly mimeType: "image/jpeg";
      readonly data: string;
    }
  | {
      readonly active: false;
    };

/**
 * Captures one fail-closed JPEG frame of `WinSta0\Winlogon` through
 * `SollaElevationService`. Returns `{ active: false }` when Winlogon is not the
 * active input desktop, or `null` when the service is unavailable.
 */
export async function captureWindowsSecureDesktopFrame(
  options: WindowsSecureDesktopCaptureOptions = {},
): Promise<WindowsSecureDesktopCaptureResult | null> {
  const reply = await queryWindowsElevationPipe(
    {
      kind: "capture-secure-desktop",
      ...(options.bounds ? { bounds: options.bounds } : {}),
      ...(options.maxWidth !== undefined ? { maxWidth: options.maxWidth } : {}),
      ...(options.jpegQuality !== undefined ? { jpegQuality: options.jpegQuality } : {}),
    },
    2_500,
  );
  if (!reply || reply.ok !== true) return null;
  if (reply.active !== true) return { active: false };
  if (
    typeof reply.data !== "string" ||
    reply.data.length === 0 ||
    typeof reply.width !== "number" ||
    typeof reply.height !== "number" ||
    reply.width < 1 ||
    reply.height < 1
  ) {
    return null;
  }
  return {
    active: true,
    width: Math.round(reply.width),
    height: Math.round(reply.height),
    mimeType: "image/jpeg",
    data: reply.data,
  };
}

async function queryWindowsElevationPipe(
  payload: Record<string, unknown>,
  timeoutMs = 4_000,
  userDataDir?: string,
): Promise<Record<string, unknown> | null> {
  const authToken = await getWindowsElevationPipeAuthToken(userDataDir);
  if (!authToken) return null;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: Record<string, unknown> | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {
        // Ignore teardown errors.
      }
      resolve(value);
    };
    const socket = NodeNet.createConnection(WINDOWS_ELEVATION_PIPE_PATH);
    const timer = setTimeout(() => finish(null), timeoutMs);
    let buffer = "";
    socket.once("error", () => finish(null));
    socket.once("connect", () => {
      socket.write(`${JSON.stringify({ ...payload, authToken })}\n`);
    });
    socket.on("data", (chunk: Buffer | string) => {
      buffer += String(chunk);
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const line = buffer.slice(0, newline).trim();
      try {
        finish(JSON.parse(line) as Record<string, unknown>);
      } catch {
        finish(null);
      }
    });
    socket.once("end", () => finish(null));
  });
}

async function resolveWindowsServiceSourcePath(): Promise<string | null> {
  const candidates = [
    NodePath.resolve(
      process.resourcesPath ?? "",
      "windows-elevation-service",
      "SollaElevationService.cs",
    ),
    NodePath.resolve(
      process.cwd(),
      "apps",
      "desktop",
      "native",
      "windows-elevation-service",
      "SollaElevationService.cs",
    ),
  ];
  for (const candidate of candidates) {
    try {
      await NodeFS.promises.access(candidate, NodeFS.constants.R_OK);
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

/**
 * Returns the machine-wide admin-owned directory for the Windows Elevation
 * Service binary and authorized-client config, never inside user-writable `%APPDATA%`.
 */
export function resolveWindowsServiceDirectory(
  programDataDir = process.env.ProgramData ?? String.raw`C:\ProgramData`,
): string {
  return NodePath.win32.join(programDataDir, "Solla Code", "ElevationService");
}

export function resolveWindowsServiceBinaryTarget(programDataDir?: string): string {
  return NodePath.win32.join(
    resolveWindowsServiceDirectory(programDataDir),
    "SollaElevationService.exe",
  );
}

export function resolveWindowsServiceConfigPath(programDataDir?: string): string {
  return NodePath.win32.join(
    resolveWindowsServiceDirectory(programDataDir),
    WINDOWS_ELEVATION_CONFIG_FILENAME,
  );
}

function quotePowerShellLiteral(value: string): string {
  if (value.includes("\0") || value.includes("\r") || value.includes("\n")) {
    throw new Error("Invalid control character in Windows service installer path.");
  }
  return `'${value.replaceAll("'", "''")}'`;
}

export interface WindowsServiceInstallScriptOptions {
  readonly sourcePath: string;
  readonly binaryPath: string;
  readonly configPath: string;
  readonly tokenPath: string;
  readonly clientExePath: string;
  readonly cscPath: string;
  readonly wpfRefDir: string;
  readonly serviceName?: string;
}

/**
 * Builds the elevated PowerShell script that locks down the `%ProgramData%`
 * service directory with administrator ownership and strict ACLs before
 * compiling `SollaElevationService.cs` directly inside that protected directory
 * and writing the SYSTEM/Administrators-only `authorized-client.json` config.
 */
export function buildWindowsServiceInstallScript(
  options: WindowsServiceInstallScriptOptions,
): string {
  const serviceName = options.serviceName ?? WINDOWS_ELEVATION_SERVICE_NAME;
  const serviceDir = NodePath.win32.dirname(options.binaryPath);
  const serviceParentDir = NodePath.win32.dirname(serviceDir);
  const stagedBinaryPath = NodePath.win32.join(serviceDir, "SollaElevationService.staging.exe");

  return [
    "$ErrorActionPreference = 'Stop'",
    `$parentDir = ${quotePowerShellLiteral(serviceParentDir)}`,
    `$dir = ${quotePowerShellLiteral(serviceDir)}`,
    `$bin = ${quotePowerShellLiteral(options.binaryPath)}`,
    `$staged = ${quotePowerShellLiteral(stagedBinaryPath)}`,
    `$cfg = ${quotePowerShellLiteral(options.configPath)}`,
    `$src = ${quotePowerShellLiteral(options.sourcePath)}`,
    `$tokenPath = ${quotePowerShellLiteral(options.tokenPath)}`,
    `$clientExe = ${quotePowerShellLiteral(options.clientExePath)}`,
    `$csc = ${quotePowerShellLiteral(options.cscPath)}`,
    `$wpf = ${quotePowerShellLiteral(options.wpfRefDir)}`,
    `$svc = ${quotePowerShellLiteral(serviceName)}`,
    "foreach ($checkDir in @($parentDir, $dir)) { if (Test-Path -LiteralPath $checkDir) { $item = Get-Item -LiteralPath $checkDir -Force; if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'Refusing to install into a symlinked service directory.' } } }",
    "New-Item -ItemType Directory -Path $dir -Force | Out-Null",
    "& icacls.exe $dir /setowner '*S-1-5-32-544' | Out-Null",
    "if ($LASTEXITCODE -ne 0) { throw 'Failed to set service directory owner.' }",
    "& icacls.exe $dir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' | Out-Null",
    "if ($LASTEXITCODE -ne 0) { throw 'Failed to apply service directory ACLs.' }",
    "foreach ($target in @($staged, $bin, $cfg)) { if (Test-Path -LiteralPath $target) { $item = Get-Item -LiteralPath $target -Force; if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'Refusing to overwrite a symlinked service file.' } } }",
    "if (Test-Path -LiteralPath $staged) { Remove-Item -LiteralPath $staged -Force }",
    "& $csc /nologo /target:exe /optimize+ /platform:x64 /r:System.ServiceProcess.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll ('/r:' + (Join-Path $wpf 'UIAutomationClient.dll')) ('/r:' + (Join-Path $wpf 'UIAutomationTypes.dll')) ('/r:' + (Join-Path $wpf 'WindowsBase.dll')) ('/out:' + $staged) $src",
    "if ($LASTEXITCODE -ne 0) { throw 'Failed to compile Windows Elevation Service.' }",
    "$token = [System.IO.File]::ReadAllText($tokenPath).Trim()",
    "if ($token -notmatch '^[0-9a-f]{64}$') { throw 'Invalid Windows Elevation Service authentication token.' }",
    "$configJson = @{ clientExePath = $clientExe; authToken = $token } | ConvertTo-Json -Compress",
    "[System.IO.File]::WriteAllText($cfg, $configJson, (New-Object System.Text.UTF8Encoding($false)))",
    "& icacls.exe $cfg /setowner '*S-1-5-32-544' | Out-Null",
    "if ($LASTEXITCODE -ne 0) { throw 'Failed to set authorized-client config owner.' }",
    "& icacls.exe $cfg /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F' | Out-Null",
    "if ($LASTEXITCODE -ne 0) { throw 'Failed to apply authorized-client config ACLs.' }",
    "& sc.exe stop $svc | Out-Null",
    "for ($i = 0; $i -lt 20; $i++) { $s = Get-Service $svc -ErrorAction SilentlyContinue; if ($null -eq $s -or $s.Status -eq 'Stopped') { break }; Start-Sleep -Milliseconds 150 }",
    "& sc.exe delete $svc | Out-Null",
    "Start-Sleep -Milliseconds 300",
    "Move-Item -LiteralPath $staged -Destination $bin -Force",
    "& icacls.exe $bin /setowner '*S-1-5-32-544' | Out-Null",
    "if ($LASTEXITCODE -ne 0) { throw 'Failed to set service binary owner.' }",
    "& icacls.exe $bin /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F' '*S-1-5-32-545:RX' | Out-Null",
    "if ($LASTEXITCODE -ne 0) { throw 'Failed to apply service binary ACLs.' }",
    "New-Service -Name $svc -BinaryPathName ('\"' + $bin + '\"') -DisplayName 'Solla Code Elevation Service' -StartupType Automatic | Out-Null",
    "Start-Service -Name $svc",
  ].join("\n");
}

export function buildWindowsServiceUninstallScript(options: {
  readonly binaryPath: string;
  readonly configPath: string;
  readonly serviceName?: string;
}): string {
  const serviceName = options.serviceName ?? WINDOWS_ELEVATION_SERVICE_NAME;
  return [
    "$ErrorActionPreference = 'Stop'",
    `$svc = ${quotePowerShellLiteral(serviceName)}`,
    `$bin = ${quotePowerShellLiteral(options.binaryPath)}`,
    `$cfg = ${quotePowerShellLiteral(options.configPath)}`,
    "& sc.exe stop $svc | Out-Null",
    "for ($i = 0; $i -lt 20; $i++) { $s = Get-Service $svc -ErrorAction SilentlyContinue; if ($null -eq $s -or $s.Status -eq 'Stopped') { break }; Start-Sleep -Milliseconds 150 }",
    "& sc.exe delete $svc | Out-Null",
    "Start-Sleep -Milliseconds 300",
    "foreach ($target in @($cfg, $bin)) { if (Test-Path -LiteralPath $target) { $item = Get-Item -LiteralPath $target -Force; if (-not ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { Remove-Item -LiteralPath $target -Force } } }",
  ].join("\n");
}

function normalizePlatform(platform: NodeJS.Platform): DesktopHostElevationStatus["platform"] {
  if (platform === "darwin" || platform === "win32" || platform === "linux") return platform;
  return "other";
}

async function probeMacosAuthWindow(): Promise<MacosDetectedAuthWindow | null> {
  const result = await runCommandWithTimeout(
    "/usr/bin/osascript",
    ["-l", "JavaScript", "-e", MACOS_AUTH_WINDOW_PROBE_SCRIPT],
    { timeoutMs: 2_000 },
  );
  if (result.exitCode !== 0) throw new Error("Could not check macOS approval windows.");
  return parseMacosAuthWindowProbeOutput(result.stdout);
}

/**
 * Lists the titled buttons of a native dialog (for example "Don’t Allow" and
 * "Allow" on a macOS Privacy prompt) through the Accessibility API, in the
 * dialog's own order. The pid comes from the window probe, passed as argv.
 */
export const MACOS_DIALOG_BUTTONS_SCRIPT = String.raw`
ObjC.import("ApplicationServices");
function attr(element, name) {
  var ref = Ref();
  return $.AXUIElementCopyAttributeValue(element, $(name), ref) === 0 ? ref[0] : null;
}
function text(value) {
  if (!value) return "";
  try { return String(ObjC.unwrap(ObjC.castRefToObject(value))); } catch (_) { return ""; }
}
function run(argv) {
  var windows = attr($.AXUIElementCreateApplication(Number(argv[0])), "AXWindows");
  var list = windows ? ObjC.castRefToObject(windows) : null;
  for (var i = 0; list && i < list.count; i += 1) {
    var children = attr(list.objectAtIndex(i), "AXChildren");
    var kids = children ? ObjC.castRefToObject(children) : null;
    var titles = [];
    for (var j = 0; kids && j < kids.count; j += 1) {
      var child = kids.objectAtIndex(j);
      if (text(attr(child, "AXRole")) !== "AXButton") continue;
      var title = text(attr(child, "AXTitle")).trim();
      if (title) titles.push(title);
    }
    if (titles.length > 0) return JSON.stringify(titles);
  }
  return "[]";
}
`;

/** Presses the dialog button with exactly this title (argv: pid, title). */
export const MACOS_PRESS_DIALOG_BUTTON_SCRIPT = String.raw`
ObjC.import("ApplicationServices");
function attr(element, name) {
  var ref = Ref();
  return $.AXUIElementCopyAttributeValue(element, $(name), ref) === 0 ? ref[0] : null;
}
function text(value) {
  if (!value) return "";
  try { return String(ObjC.unwrap(ObjC.castRefToObject(value))); } catch (_) { return ""; }
}
function run(argv) {
  var wanted = String(argv[1]);
  var windows = attr($.AXUIElementCreateApplication(Number(argv[0])), "AXWindows");
  var list = windows ? ObjC.castRefToObject(windows) : null;
  for (var i = 0; list && i < list.count; i += 1) {
    var children = attr(list.objectAtIndex(i), "AXChildren");
    var kids = children ? ObjC.castRefToObject(children) : null;
    for (var j = 0; kids && j < kids.count; j += 1) {
      var child = kids.objectAtIndex(j);
      if (text(attr(child, "AXRole")) !== "AXButton") continue;
      if (text(attr(child, "AXTitle")).trim() !== wanted) continue;
      return $.AXUIElementPerformAction(child, $("AXPress")) === 0 ? "pressed" : "refused";
    }
  }
  return "missing";
}
`;

const MAX_NATIVE_CHOICE_LENGTH = 64;
const MAX_NATIVE_CHOICES = 4;
/** Raw bytes that still fit the prompt image limit once base64-encoded. */
const MAX_DIALOG_CAPTURE_BYTES = Math.floor((HOST_APPROVAL_PROMPT_IMAGE_MAX_BASE64_LENGTH * 3) / 4);

/** Accepts only the shape the buttons script prints; anything else means no buttons. */
export function parseMacosDialogButtonsOutput(stdout: string): ReadonlyArray<string> {
  try {
    const parsed = JSON.parse(stdout.trim()) as unknown;
    if (!Array.isArray(parsed)) return [];
    const titles = parsed
      .filter((title): title is string => typeof title === "string")
      .map((title) => title.trim())
      .filter((title) => title.length > 0 && title.length <= MAX_NATIVE_CHOICE_LENGTH);
    return [...new Set(titles)].slice(0, MAX_NATIVE_CHOICES);
  } catch {
    return [];
  }
}

export interface MacosDialogControl {
  readonly readButtons: (pid: number) => Promise<ReadonlyArray<string>>;
  readonly pressButton: (pid: number, title: string) => Promise<boolean>;
  readonly capture: (
    windowNumber: number,
  ) => Promise<{ readonly base64: string; readonly mimeType: "image/png" } | null>;
}

const macosDialogControl: MacosDialogControl = {
  readButtons: async (pid) => {
    const result = await runCommandWithTimeout(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", MACOS_DIALOG_BUTTONS_SCRIPT, String(pid)],
      { timeoutMs: 3_000 },
    );
    return result.exitCode === 0 ? parseMacosDialogButtonsOutput(result.stdout) : [];
  },
  pressButton: async (pid, title) => {
    const result = await runCommandWithTimeout(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", MACOS_PRESS_DIALOG_BUTTON_SCRIPT, String(pid), title],
      { timeoutMs: 3_000 },
    );
    return result.exitCode === 0 && result.stdout.trim() === "pressed";
  },
  capture: async (windowNumber) => {
    const directory = await NodeFS.promises.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "solla-dialog-"),
    );
    const file = NodePath.join(directory, "dialog.png");
    try {
      const result = await runCommandWithTimeout(
        "/usr/sbin/screencapture",
        ["-x", "-o", "-t", "png", "-l", String(windowNumber), file],
        { timeoutMs: 3_000 },
      );
      if (result.exitCode !== 0) return null;
      const stat = await NodeFS.promises.stat(file);
      if (stat.size === 0 || stat.size > MAX_DIALOG_CAPTURE_BYTES) return null;
      const bytes = await NodeFS.promises.readFile(file);
      return { base64: bytes.toString("base64"), mimeType: "image/png" };
    } catch {
      return null;
    } finally {
      await NodeFS.promises.rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  },
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class HostElevationManager {
  private readonly platform: NodeJS.Platform;
  private readonly userDataDir: string;
  private readonly probeMacos: typeof probeMacosAuthWindow;
  private readonly unlockMacos: typeof unlockMacosLoginKeychain;
  private readonly macosDialog: MacosDialogControl;
  /** Buttons and picture of the open Privacy dialog, read once per dialog. */
  private macosDialogDetails:
    | {
        readonly promptId: string;
        readonly choices: ReadonlyArray<string>;
        readonly image: Awaited<ReturnType<MacosDialogControl["capture"]>>;
      }
    | undefined;
  private macosPoll: Promise<DesktopHostElevationDetectedPrompt | null> | undefined;
  private macosPrompt: DesktopHostElevationDetectedPrompt | null = null;
  private snoozedUntil = 0;
  private keychainPreferenceRevision = 0;
  private rememberedPassword:
    | { readonly secret: Buffer; readonly expiresAt: number; readonly timer: NodeJS.Timeout }
    | undefined;

  constructor(options: {
    readonly platform: NodeJS.Platform;
    readonly userDataDir: string;
    readonly probeMacos?: typeof probeMacosAuthWindow;
    readonly unlockMacos?: typeof unlockMacosLoginKeychain;
    readonly macosDialog?: MacosDialogControl;
  }) {
    this.platform = options.platform;
    this.userDataDir = options.userDataDir;
    setWindowsElevationUserDataDir(options.userDataDir);
    this.probeMacos = options.probeMacos ?? probeMacosAuthWindow;
    this.unlockMacos = options.unlockMacos ?? unlockMacosLoginKeychain;
    this.macosDialog = options.macosDialog ?? macosDialogControl;
  }

  async getStatus(): Promise<DesktopHostElevationStatus> {
    const platform = normalizePlatform(this.platform);
    if (this.platform !== "win32") {
      return {
        platform,
        windowsServiceState: "unsupported",
        macosKeychainUnlockSupported: this.platform === "darwin",
        sudoAskpassSupported: this.platform === "darwin" || this.platform === "linux",
      };
    }

    const sc = await runCommandWithTimeout("sc.exe", ["query", WINDOWS_ELEVATION_SERVICE_NAME], {
      timeoutMs: 3_000,
    });
    const state =
      sc.exitCode === 0 ? parseWindowsScQueryState(sc.stdout) : ("not-installed" as const);
    return {
      platform,
      windowsServiceState: state,
      ...(state === "not-installed"
        ? {
            windowsServiceDetail:
              "Install the optional Solla Windows Elevation Service once on this PC (requires one local UAC confirmation) to answer Windows UAC prompts remotely.",
          }
        : state === "stopped"
          ? {
              windowsServiceDetail:
                "The Solla Windows Elevation Service is installed but stopped. Re-install or start it to answer UAC prompts remotely.",
            }
          : {}),
      macosKeychainUnlockSupported: false,
      sudoAskpassSupported: false,
    };
  }

  async installWindowsService(): Promise<DesktopHostElevationStatus> {
    if (this.platform !== "win32") return this.getStatus();
    const sourcePath = await resolveWindowsServiceSourcePath();
    if (!sourcePath) {
      return {
        ...(await this.getStatus()),
        windowsServiceDetail:
          "Could not locate SollaElevationService.cs in this Solla installation.",
      };
    }

    const binaryPath = resolveWindowsServiceBinaryTarget();
    const configPath = resolveWindowsServiceConfigPath();
    const tokenPath = resolveWindowsElevationPipeTokenPath(this.userDataDir);
    const authToken = NodeCrypto.randomBytes(32).toString("hex");
    await NodeFS.promises.mkdir(this.userDataDir, { recursive: true });
    await NodeFS.promises.writeFile(tokenPath, authToken, { encoding: "utf8", mode: 0o600 });
    cachedWindowsPipeAuthToken = { dir: this.userDataDir, token: authToken };

    const clientExePath = await NodeFS.promises
      .realpath(process.execPath)
      .catch(() => process.execPath);
    const windir = process.env.WINDIR ?? String.raw`C:\Windows`;
    const cscPath = NodePath.win32.join(
      windir,
      "Microsoft.NET",
      "Framework64",
      "v4.0.30319",
      "csc.exe",
    );
    const wpfRefDir = NodePath.win32.join(
      windir,
      "Microsoft.NET",
      "Framework64",
      "v4.0.30319",
      "WPF",
    );

    const installScript = buildWindowsServiceInstallScript({
      sourcePath,
      binaryPath,
      configPath,
      tokenPath,
      clientExePath,
      cscPath,
      wpfRefDir,
    });
    const encodedScript = Buffer.from(installScript, "utf16le").toString("base64");

    const installResult = await runCommandWithTimeout(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${encodedScript}'; exit $p.ExitCode`,
      ],
      { timeoutMs: 60_000, windowsHide: false },
    );
    const status = await this.getStatus();
    if (installResult.exitCode !== 0 && status.windowsServiceState !== "running") {
      return {
        ...status,
        windowsServiceDetail:
          "Could not install the Solla Windows Elevation Service. Confirm the Windows UAC prompt and try again.",
      };
    }
    return status;
  }

  async uninstallWindowsService(): Promise<DesktopHostElevationStatus> {
    if (this.platform !== "win32") return this.getStatus();
    const uninstallScript = buildWindowsServiceUninstallScript({
      binaryPath: resolveWindowsServiceBinaryTarget(),
      configPath: resolveWindowsServiceConfigPath(),
    });
    const encodedScript = Buffer.from(uninstallScript, "utf16le").toString("base64");

    await runCommandWithTimeout(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${encodedScript}'; exit $p.ExitCode`,
      ],
      { timeoutMs: 60_000, windowsHide: false },
    );
    if (this.userDataDir) {
      await NodeFS.promises
        .rm(resolveWindowsElevationPipeTokenPath(this.userDataDir), { force: true })
        .catch(() => {});
    }
    cachedWindowsPipeAuthToken = null;
    return this.getStatus();
  }

  async pollPrompt(enabled = true): Promise<DesktopHostElevationDetectedPrompt | null> {
    if (!enabled) {
      this.keychainPreferenceRevision += 1;
      this.macosPrompt = null;
      this.snoozedUntil = 0;
      this.forgetKeychainPassword();
      return null;
    }
    if (this.platform === "win32") {
      const reply = await queryWindowsElevationPipe({ kind: "poll" }, 3_000, this.userDataDir);
      if (!reply || reply.ok !== true || !reply.prompt || typeof reply.prompt !== "object") {
        return null;
      }
      const prompt = reply.prompt as Record<string, unknown>;
      if (typeof prompt.promptId !== "string" || typeof prompt.title !== "string") return null;
      const inputMode =
        prompt.inputMode === "confirm" ||
        prompt.inputMode === "password" ||
        prompt.inputMode === "pin" ||
        prompt.inputMode === "local-only"
          ? prompt.inputMode
          : "confirm";
      return {
        promptId: prompt.promptId,
        kind: "windows-uac",
        inputMode,
        title: prompt.title,
        message:
          typeof prompt.message === "string" && prompt.message.trim().length > 0
            ? prompt.message
            : "Windows is asking for administrator approval.",
        ...(typeof prompt.appName === "string" && prompt.appName.trim().length > 0
          ? { appName: prompt.appName }
          : {}),
        ...(typeof prompt.publisher === "string" && prompt.publisher.trim().length > 0
          ? { publisher: prompt.publisher }
          : {}),
        ...(typeof prompt.commandLine === "string" && prompt.commandLine.trim().length > 0
          ? { commandLine: prompt.commandLine }
          : {}),
        ...(typeof prompt.promptImageBase64 === "string" && prompt.promptImageBase64.length > 0
          ? {
              promptImageBase64: prompt.promptImageBase64,
              promptImageMimeType:
                prompt.promptImageMimeType === "image/png" ? "image/png" : "image/jpeg",
            }
          : {}),
      };
    }

    if (this.platform === "darwin") {
      this.macosPoll ??= this.pollMacosPrompt().finally(() => {
        this.macosPoll = undefined;
      });
      return this.macosPoll;
    }

    return null;
  }

  private forgetKeychainPassword(): void {
    const remembered = this.rememberedPassword;
    if (!remembered) return;
    this.rememberedPassword = undefined;
    clearTimeout(remembered.timer);
    remembered.secret.fill(0);
  }

  private async pollMacosPrompt(): Promise<DesktopHostElevationDetectedPrompt | null> {
    const revision = this.keychainPreferenceRevision;
    const window = await this.probeMacos();
    if (revision !== this.keychainPreferenceRevision) return null;
    let prompt = window ? buildMacosDetectedPrompt(window) : null;
    // A titleless SecurityAgent window can remain visible after a successful
    // unlock. Keep its classification until that particular window closes.
    if (
      prompt?.kind === "macos-os-auth" &&
      !prompt.macosPrivacyPrompt &&
      this.macosPrompt?.kind === "macos-keychain" &&
      this.macosPrompt.promptId === prompt.promptId
    ) {
      prompt = this.macosPrompt;
    }
    if (prompt?.macosPrivacyPrompt && window?.pid !== undefined) {
      prompt = await this.withMacosDialogButtons(prompt, window.pid, window.windowNumber);
    } else if (!prompt?.macosPrivacyPrompt) {
      this.macosDialogDetails = undefined;
    }
    this.macosPrompt = prompt;
    if (prompt?.kind !== "macos-keychain") return prompt;

    const now = Date.now();
    if (now < this.snoozedUntil) return null;
    if (this.rememberedPassword && now >= this.rememberedPassword.expiresAt) {
      this.forgetKeychainPassword();
    }
    const remembered = this.rememberedPassword;
    if (remembered && window?.loginKeychainLocked === true) {
      const result = await this.unlockMacos(remembered.secret.toString("utf8"));
      if (revision !== this.keychainPreferenceRevision) return null;
      if (result.applied) return null;
      if (this.rememberedPassword === remembered) this.forgetKeychainPassword();
    }
    return prompt;
  }

  /**
   * A Privacy dialog's own buttons and picture, so the person can answer it
   * from any device. Read once per dialog; a dialog whose buttons cannot be
   * read stays a notice to answer on the Mac.
   */
  private async withMacosDialogButtons(
    prompt: DesktopHostElevationDetectedPrompt,
    pid: number,
    windowNumber: number,
  ): Promise<DesktopHostElevationDetectedPrompt> {
    let details = this.macosDialogDetails;
    if (details?.promptId !== prompt.promptId) {
      const [choices, image] = await Promise.all([
        this.macosDialog.readButtons(pid).catch(() => []),
        this.macosDialog.capture(windowNumber).catch(() => null),
      ]);
      details = { promptId: prompt.promptId, choices, image };
      this.macosDialogDetails = details;
    }
    const [firstChoice, ...otherChoices] = details.choices;
    if (firstChoice === undefined) return prompt;
    return {
      ...prompt,
      message:
        "Choose an answer here and Solla presses that button in the dialog on the Mac, or answer it on the Mac.",
      nativeChoices: [firstChoice, ...otherChoices],
      ...(details.image
        ? { promptImageBase64: details.image.base64, promptImageMimeType: details.image.mimeType }
        : {}),
    };
  }

  /**
   * Presses one of the open dialog's own buttons, then confirms the dialog
   * actually closed. Only a button read from this same dialog is pressed.
   */
  private async pressMacosDialogButton(
    promptId: string,
    choice: string,
  ): Promise<DesktopHostElevationApplyResult> {
    const window = this.platform === "darwin" ? await this.probeMacos() : null;
    const details = this.macosDialogDetails;
    if (
      !window ||
      window.pid === undefined ||
      buildMacosDetectedPrompt(window).promptId !== promptId ||
      details?.promptId !== promptId
    ) {
      return { applied: false, detail: "This dialog is no longer open on the Mac." };
    }
    if (!details.choices.includes(choice)) {
      return { applied: false, detail: "That button is not on this dialog." };
    }
    if (!(await this.macosDialog.pressButton(window.pid, choice).catch(() => false))) {
      return {
        applied: false,
        detail: `Could not press “${choice}”. Answer the dialog on the Mac.`,
      };
    }
    for (let check = 0; check < 8; check += 1) {
      await sleep(250);
      const next = await this.probeMacos().catch(() => window);
      if (!next || buildMacosDetectedPrompt(next).promptId !== promptId) {
        return { applied: true, detail: `Pressed “${choice}” on the Mac.` };
      }
    }
    return {
      applied: false,
      detail: `Pressed “${choice}”, but the dialog is still open on the Mac.`,
    };
  }

  async applyPromptResponse(
    input: DesktopHostElevationApplyInput,
  ): Promise<DesktopHostElevationApplyResult> {
    if (input.nativeChoice !== undefined) {
      return this.pressMacosDialogButton(input.promptId, input.nativeChoice);
    }
    const preference = input.keychainPreference;
    if (preference) {
      if (
        this.platform !== "darwin" ||
        input.kind !== "macos-keychain" ||
        this.macosPrompt?.kind !== "macos-keychain" ||
        this.macosPrompt.promptId !== input.promptId
      ) {
        return { applied: false, detail: "This login keychain prompt is no longer active." };
      }
      if (preference.mode === "dismiss") {
        if (input.decision !== "deny" || input.secret || input.action) return { applied: false };
        this.keychainPreferenceRevision += 1;
        this.forgetKeychainPassword();
        this.snoozedUntil = Date.now() + preference.minutes * 60_000;
        return { applied: true };
      }
      if (input.decision !== "approve" || input.action !== "unlock-keychain" || !input.secret) {
        return { applied: false, detail: "Enter your macOS login password to enable auto-unlock." };
      }
    }

    if (input.kind === "windows-uac" && this.platform === "win32") {
      const reply = await queryWindowsElevationPipe(
        {
          kind: "respond",
          promptId: input.promptId,
          decision: input.decision,
          ...(input.secret !== undefined ? { secret: input.secret } : {}),
        },
        5_000,
        this.userDataDir,
      );
      if (!reply || reply.ok !== true) {
        return {
          applied: false,
          detail:
            typeof reply?.error === "string"
              ? reply.error
              : "Could not reach the Solla Windows Elevation Service.",
        };
      }
      return {
        applied: reply.applied === true,
        ...(typeof reply.detail === "string" ? { detail: reply.detail } : {}),
      };
    }

    if (
      this.platform === "darwin" &&
      input.decision === "approve" &&
      (input.kind === "macos-keychain" || input.action === "unlock-keychain")
    ) {
      const revisionBeforeProbe = this.keychainPreferenceRevision;
      const window = await this.probeMacos();
      const active = window ? buildMacosDetectedPrompt(window) : null;
      if (
        revisionBeforeProbe !== this.keychainPreferenceRevision ||
        active?.promptId !== input.promptId ||
        !active.canUnlockKeychainFallback
      ) {
        return { applied: false, detail: "This macOS authentication prompt is no longer active." };
      }
      this.forgetKeychainPassword();
      const revision = ++this.keychainPreferenceRevision;
      const secret = input.secret ?? "";
      const result = await this.unlockMacos(secret);
      if (
        result.applied &&
        preference?.mode === "remember" &&
        revision === this.keychainPreferenceRevision
      ) {
        const durationMs = preference.minutes * 60_000;
        const timer = setTimeout(() => this.forgetKeychainPassword(), durationMs).unref();
        this.rememberedPassword = {
          secret: Buffer.from(secret, "utf8"),
          expiresAt: Date.now() + durationMs,
          timer,
        };
      }
      return result;
    }

    return { applied: input.decision === "deny" };
  }
}
