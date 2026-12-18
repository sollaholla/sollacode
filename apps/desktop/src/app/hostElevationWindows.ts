// @effect-diagnostics nodeBuiltinImport:off - Interacts with Windows elevation helpers (named pipes, sc.exe, csc.exe, powershell.exe).
// @effect-diagnostics globalTimers:off - Enforces wall-clock timeouts on Windows named pipe queries.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import type {
  DesktopHostElevationApplyInput,
  DesktopHostElevationApplyResult,
  DesktopHostElevationDetectedPrompt,
  DesktopHostElevationServiceState,
  DesktopHostElevationStatus,
} from "@t3tools/contracts";

import { runCommandWithTimeout } from "./hostElevationProcess.ts";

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

export function parseWindowsScQueryState(stdout: string): DesktopHostElevationServiceState {
  if (/STATE\s*:\s*4\s+RUNNING/i.test(stdout)) return "running";
  if (/STATE\s*:\s*[123567]\s+/i.test(stdout)) return "stopped";
  return "not-installed";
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

const MAX_ELEVATION_PIPE_HANDSHAKE_BYTES = 16 * 1024;
const MAX_ELEVATION_PIPE_RESPONSE_BYTES = 6 * 1024 * 1024;
const PIPE_NONCE_HEX_RE = /^[0-9a-f]{16,64}$/iu;

export function computeWindowsElevationChallengeProof(
  authToken: string,
  purpose: "solla-elev-server" | "solla-elev-client",
  clientNonce: string,
  serverNonce: string,
): string {
  return NodeCrypto.createHmac("sha256", authToken)
    .update(`${purpose}:${clientNonce}:${serverNonce}`)
    .digest("hex");
}

export function verifyWindowsElevationServerProof(
  authToken: string,
  clientNonce: string,
  serverNonce: unknown,
  serverProof: unknown,
): serverNonce is string {
  if (
    typeof serverNonce !== "string" ||
    typeof serverProof !== "string" ||
    !PIPE_NONCE_HEX_RE.test(serverNonce) ||
    !/^[0-9a-f]{64}$/iu.test(serverProof)
  ) {
    return false;
  }
  const expected = Buffer.from(
    computeWindowsElevationChallengeProof(authToken, "solla-elev-server", clientNonce, serverNonce),
    "utf8",
  );
  const actual = Buffer.from(serverProof.toLowerCase(), "utf8");
  return expected.byteLength === actual.byteLength && NodeCrypto.timingSafeEqual(expected, actual);
}

export async function queryWindowsElevationPipe(
  payload: Record<string, unknown>,
  timeoutMs = 4_000,
  userDataDir?: string,
  pipePath: string = WINDOWS_ELEVATION_PIPE_PATH,
): Promise<Record<string, unknown> | null> {
  const authToken = await getWindowsElevationPipeAuthToken(userDataDir);
  if (!authToken) return null;
  const clientNonce = NodeCrypto.randomBytes(16).toString("hex");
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
    const socket = NodeNet.createConnection(pipePath);
    const timer = setTimeout(() => finish(null), timeoutMs);
    let stage: "challenge" | "response" = "challenge";
    let buffer = "";
    let bufferedBytes = 0;

    const processLines = () => {
      for (;;) {
        if (settled) return;
        const newline = buffer.indexOf("\n");
        if (newline < 0) return;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        bufferedBytes = Buffer.byteLength(buffer, "utf8");
        if (stage === "challenge") {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(line) as Record<string, unknown>;
          } catch {
            finish(null);
            return;
          }
          if (
            parsed.ok !== true ||
            !verifyWindowsElevationServerProof(
              authToken,
              clientNonce,
              parsed.serverNonce,
              parsed.serverProof,
            )
          ) {
            finish(null);
            return;
          }
          const clientProof = computeWindowsElevationChallengeProof(
            authToken,
            "solla-elev-client",
            clientNonce,
            parsed.serverNonce,
          );
          stage = "response";
          socket.write(`${JSON.stringify({ ...payload, clientProof })}\n`);
          continue;
        }
        try {
          finish(JSON.parse(line) as Record<string, unknown>);
        } catch {
          finish(null);
        }
        return;
      }
    };

    socket.once("error", () => finish(null));
    socket.once("connect", () => {
      // Authenticate the pipe server via HMAC challenge-response BEFORE sending
      // any client proof or UAC credential payload so pipe squatters learn nothing.
      socket.write(`${JSON.stringify({ kind: "challenge", clientNonce })}\n`);
    });
    socket.on("data", (chunk: Buffer | string) => {
      const chunkBytes =
        typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.length;
      const limit =
        stage === "challenge"
          ? MAX_ELEVATION_PIPE_HANDSHAKE_BYTES
          : MAX_ELEVATION_PIPE_RESPONSE_BYTES;
      bufferedBytes += chunkBytes;
      if (bufferedBytes > limit) {
        finish(null);
        return;
      }
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      processLines();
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

// PowerShell lexes ASCII `'` plus Unicode smart single quotes (U+2018–U+201B)
// as single-quoted string delimiters, so all five must be doubled inside `'...'`.
const POWERSHELL_SINGLE_QUOTE_RE = /['\u2018\u2019\u201a\u201b]/gu;

function quotePowerShellLiteral(value: string): string {
  if (value.includes("\0") || value.includes("\r") || value.includes("\n")) {
    throw new Error("Invalid control character in Windows service installer path.");
  }
  return `'${value.replace(POWERSHELL_SINGLE_QUOTE_RE, (quote) => `${quote}${quote}`)}'`;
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
export function parseWindowsWhoamiSid(stdout: string): string | null {
  const match = stdout.match(/\b(S-\d+-\d+(?:-\d+)+)\b/);
  return match?.[1] ?? null;
}

/**
 * Persists the 256-bit elevation pipe token to `tokenPath` without exposing it
 * to other local accounts. On Windows, POSIX `mode: 0o600` is a no-op, so we
 * pre-create an empty file exclusively and lock its NTFS DACL to the owning
 * user SID, LocalSystem, and Administrators before writing any secret bytes.
 */
export async function writeRestrictedWindowsPipeAuthToken(
  tokenPath: string,
  authToken: string,
  options?: {
    readonly applyWindowsAcl?: boolean;
    readonly runCommand?: typeof runCommandWithTimeout;
  },
): Promise<void> {
  const applyWindowsAcl = options?.applyWindowsAcl ?? true;
  const execCommand = options?.runCommand ?? runCommandWithTimeout;
  await NodeFS.promises.mkdir(NodePath.dirname(tokenPath), { recursive: true });
  await NodeFS.promises.rm(tokenPath, { force: true });

  const createFlags =
    NodeFS.constants.O_WRONLY | NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL;
  const createdHandle = await NodeFS.promises.open(tokenPath, createFlags, 0o600);
  await createdHandle.close();

  try {
    if (applyWindowsAcl) {
      const whoami = await execCommand("whoami.exe", ["/user", "/fo", "csv", "/nh"], {
        timeoutMs: 3_000,
      });
      const currentUserSid = whoami.exitCode === 0 ? parseWindowsWhoamiSid(whoami.stdout) : null;
      if (!currentUserSid) {
        throw new Error("Could not resolve current Windows user SID for elevation token ACL.");
      }
      const icacls = await execCommand(
        "icacls.exe",
        [
          tokenPath,
          "/inheritance:r",
          "/grant:r",
          `*${currentUserSid}:F`,
          "*S-1-5-18:F",
          "*S-1-5-32-544:F",
        ],
        { timeoutMs: 5_000 },
      );
      if (icacls.exitCode !== 0) {
        throw new Error("Could not lock down Windows elevation pipe token ACL.");
      }
    }

    const stat = await NodeFS.promises.lstat(tokenPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error("Refusing to write Windows elevation pipe token to a non-regular file.");
    }
    const writeFlags =
      NodeFS.constants.O_WRONLY | NodeFS.constants.O_TRUNC | (NodeFS.constants.O_NOFOLLOW ?? 0);
    const writeHandle = await NodeFS.promises.open(tokenPath, writeFlags, 0o600);
    try {
      await writeHandle.writeFile(authToken, { encoding: "utf8" });
    } finally {
      await writeHandle.close();
    }
  } catch (error) {
    await NodeFS.promises.rm(tokenPath, { force: true }).catch(() => {});
    throw error;
  }
}

export function buildWindowsServiceInstallScript(
  options: WindowsServiceInstallScriptOptions,
): string {
  const serviceName = options.serviceName ?? WINDOWS_ELEVATION_SERVICE_NAME;
  const serviceDir = NodePath.win32.dirname(options.binaryPath);
  const serviceParentDir = NodePath.win32.dirname(serviceDir);
  const stagedBinaryPath = NodePath.win32.join(serviceDir, "SollaElevationService.staging.exe");
  const stagedConfigPath = NodePath.win32.join(serviceDir, "authorized-client.staging.json");

  return [
    "$ErrorActionPreference = 'Stop'",
    `$parentDir = ${quotePowerShellLiteral(serviceParentDir)}`,
    `$dir = ${quotePowerShellLiteral(serviceDir)}`,
    `$bin = ${quotePowerShellLiteral(options.binaryPath)}`,
    `$staged = ${quotePowerShellLiteral(stagedBinaryPath)}`,
    `$cfg = ${quotePowerShellLiteral(options.configPath)}`,
    `$stagedCfg = ${quotePowerShellLiteral(stagedConfigPath)}`,
    `$src = ${quotePowerShellLiteral(options.sourcePath)}`,
    `$tokenPath = ${quotePowerShellLiteral(options.tokenPath)}`,
    `$clientExe = ${quotePowerShellLiteral(options.clientExePath)}`,
    `$csc = ${quotePowerShellLiteral(options.cscPath)}`,
    `$wpf = ${quotePowerShellLiteral(options.wpfRefDir)}`,
    `$svc = ${quotePowerShellLiteral(serviceName)}`,
    // Harden `$parentDir` BEFORE creating `$dir` so a standard user who
    // pre-created `%ProgramData%\Solla Code` with CREATOR OWNER rights cannot
    // rename `ElevationService` and hijack NT AUTHORITY\SYSTEM execution.
    // Use `/L` on `icacls.exe` and re-check `ReparsePoint` afterward so a
    // symlink race cannot redirect ACL operations or directory creation.
    // Grant ONLY SYSTEM (`*S-1-5-18`) and Administrators (`*S-1-5-32-544`) —
    // never `BUILTIN\Users` — so newly written files like `$stagedCfg`/`$cfg`
    // are never exposed to standard users even briefly during installation.
    "if (-not (Test-Path -LiteralPath $parentDir)) { New-Item -ItemType Directory -Path $parentDir -Force | Out-Null }",
    "$parentItem = Get-Item -LiteralPath $parentDir -Force",
    "if ($parentItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'Refusing to install into a symlinked service parent directory.' }",
    "& icacls.exe $parentDir /L /setowner '*S-1-5-32-544' | Out-Null",
    "if ($LASTEXITCODE -ne 0) { throw 'Failed to set service parent directory owner.' }",
    "& icacls.exe $parentDir /L /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null",
    "if ($LASTEXITCODE -ne 0) { throw 'Failed to lock down service parent directory permissions.' }",
    "$parentItemAfter = Get-Item -LiteralPath $parentDir -Force",
    "if ($parentItemAfter.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'Refusing to install into a symlinked service parent directory.' }",
    "if (Test-Path -LiteralPath $dir) { $dirItem = Get-Item -LiteralPath $dir -Force; if ($dirItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'Refusing to install into a symlinked service directory.' } }",
    "New-Item -ItemType Directory -Path $dir -Force | Out-Null",
    "$dirItemAfter = Get-Item -LiteralPath $dir -Force",
    "if ($dirItemAfter.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'Refusing to install into a symlinked service directory.' }",
    "& icacls.exe $dir /L /setowner '*S-1-5-32-544' | Out-Null",
    "if ($LASTEXITCODE -ne 0) { throw 'Failed to set service directory owner.' }",
    "& icacls.exe $dir /L /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null",
    "if ($LASTEXITCODE -ne 0) { throw 'Failed to apply service directory ACLs.' }",
    "$dirItemPostAcl = Get-Item -LiteralPath $dir -Force",
    "if ($dirItemPostAcl.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'Refusing to install into a symlinked service directory.' }",
    "foreach ($target in @($staged, $stagedCfg, $bin, $cfg)) { if (Test-Path -LiteralPath $target) { $item = Get-Item -LiteralPath $target -Force; if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'Refusing to overwrite a symlinked service file.' } } }",
    "if (Test-Path -LiteralPath $staged) { Remove-Item -LiteralPath $staged -Force }",
    "if (Test-Path -LiteralPath $stagedCfg) { Remove-Item -LiteralPath $stagedCfg -Force }",
    "& $csc /nologo /target:exe /optimize+ /platform:x64 /r:System.ServiceProcess.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll ('/r:' + (Join-Path $wpf 'UIAutomationClient.dll')) ('/r:' + (Join-Path $wpf 'UIAutomationTypes.dll')) ('/r:' + (Join-Path $wpf 'WindowsBase.dll')) ('/out:' + $staged) $src",
    "if ($LASTEXITCODE -ne 0) { throw 'Failed to compile Windows Elevation Service.' }",
    "$token = [System.IO.File]::ReadAllText($tokenPath).Trim()",
    "if ($token -notmatch '^[0-9a-f]{64}$') { throw 'Invalid Windows Elevation Service authentication token.' }",
    "$configJson = @{ clientExePath = $clientExe; authToken = $token } | ConvertTo-Json -Compress",
    // Write authorized-client config exclusively to a freshly created staging
    // file inside locked `$dir` (never in-place over a pre-created/hardlinked
    // `$cfg`), lock its ACLs, unlink any prior `$cfg`, then swap atomically.
    "$cfgBytes = (New-Object System.Text.UTF8Encoding($false)).GetBytes($configJson)",
    "$cfgStream = [System.IO.File]::Open($stagedCfg, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)",
    "try { $cfgStream.Write($cfgBytes, 0, $cfgBytes.Length) } finally { $cfgStream.Dispose() }",
    "& icacls.exe $stagedCfg /L /setowner '*S-1-5-32-544' | Out-Null",
    "if ($LASTEXITCODE -ne 0) { throw 'Failed to set staged config owner.' }",
    "& icacls.exe $stagedCfg /L /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F' | Out-Null",
    "if ($LASTEXITCODE -ne 0) { throw 'Failed to apply staged config ACLs.' }",
    "if (Test-Path -LiteralPath $cfg) { Remove-Item -LiteralPath $cfg -Force }",
    "Move-Item -LiteralPath $stagedCfg -Destination $cfg -Force",
    "& icacls.exe $cfg /L /setowner '*S-1-5-32-544' | Out-Null",
    "if ($LASTEXITCODE -ne 0) { throw 'Failed to set authorized-client config owner.' }",
    "& icacls.exe $cfg /L /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F' | Out-Null",
    "if ($LASTEXITCODE -ne 0) { throw 'Failed to apply authorized-client config ACLs.' }",
    "& sc.exe stop $svc | Out-Null",
    "for ($i = 0; $i -lt 20; $i++) { $s = Get-Service $svc -ErrorAction SilentlyContinue; if ($null -eq $s -or $s.Status -eq 'Stopped') { break }; Start-Sleep -Milliseconds 150 }",
    "& sc.exe delete $svc | Out-Null",
    "Start-Sleep -Milliseconds 300",
    "Move-Item -LiteralPath $staged -Destination $bin -Force",
    "& icacls.exe $bin /L /setowner '*S-1-5-32-544' | Out-Null",
    "if ($LASTEXITCODE -ne 0) { throw 'Failed to set service binary owner.' }",
    "& icacls.exe $bin /L /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F' | Out-Null",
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

export async function getWindowsElevationStatus(
  runCommand: typeof runCommandWithTimeout = runCommandWithTimeout,
): Promise<DesktopHostElevationStatus> {
  const sc = await runCommand("sc.exe", ["query", WINDOWS_ELEVATION_SERVICE_NAME], {
    timeoutMs: 3_000,
  });
  const state =
    sc.exitCode === 0 ? parseWindowsScQueryState(sc.stdout) : ("not-installed" as const);
  return {
    platform: "win32",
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

export async function installWindowsElevationService(
  userDataDir: string,
  options?: {
    readonly sourcePath?: string;
    readonly applyWindowsAcl?: boolean;
    readonly runCommand?: typeof runCommandWithTimeout;
  },
): Promise<DesktopHostElevationStatus> {
  const execCommand = options?.runCommand ?? runCommandWithTimeout;
  const sourcePath = options?.sourcePath ?? (await resolveWindowsServiceSourcePath());
  if (!sourcePath) {
    return {
      ...(await getWindowsElevationStatus(execCommand)),
      windowsServiceDetail: "Could not locate SollaElevationService.cs in this Solla installation.",
    };
  }

  const binaryPath = resolveWindowsServiceBinaryTarget();
  const configPath = resolveWindowsServiceConfigPath();
  const tokenPath = resolveWindowsElevationPipeTokenPath(userDataDir);
  const pendingTokenPath = `${tokenPath}.pending.${NodeCrypto.randomBytes(8).toString("hex")}`;
  const authToken = NodeCrypto.randomBytes(32).toString("hex");
  try {
    await writeRestrictedWindowsPipeAuthToken(pendingTokenPath, authToken, {
      ...(options?.applyWindowsAcl !== undefined
        ? { applyWindowsAcl: options.applyWindowsAcl }
        : {}),
      runCommand: execCommand,
    });
  } catch {
    return {
      ...(await getWindowsElevationStatus(execCommand)),
      windowsServiceDetail:
        "Could not secure the Windows Elevation Service authentication token file.",
    };
  }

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
    tokenPath: pendingTokenPath,
    clientExePath,
    cscPath,
    wpfRefDir,
  });
  const encodedScript = Buffer.from(installScript, "utf16le").toString("base64");

  let installResult: Awaited<ReturnType<typeof runCommandWithTimeout>>;
  try {
    installResult = await execCommand(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${encodedScript}'; exit $p.ExitCode`,
      ],
      { timeoutMs: 60_000, windowsHide: false },
    );

    if (installResult.exitCode === 0) {
      // Promote the pending token ONLY after the elevated installer succeeded so
      // cancelling UAC or hitting a compile error never breaks an existing service.
      try {
        await NodeFS.promises.rename(pendingTokenPath, tokenPath);
      } catch {
        await writeRestrictedWindowsPipeAuthToken(tokenPath, authToken, {
          ...(options?.applyWindowsAcl !== undefined
            ? { applyWindowsAcl: options.applyWindowsAcl }
            : {}),
          runCommand: execCommand,
        });
      }
      cachedWindowsPipeAuthToken = { dir: userDataDir, token: authToken };
    }
  } finally {
    await NodeFS.promises.rm(pendingTokenPath, { force: true }).catch(() => {});
  }

  const status = await getWindowsElevationStatus(execCommand);
  if (installResult.exitCode !== 0) {
    return {
      ...status,
      windowsServiceDetail:
        "Could not install the Solla Windows Elevation Service. Confirm the Windows UAC prompt and try again.",
    };
  }
  return status;
}

export async function uninstallWindowsElevationService(
  userDataDir: string,
  options?: {
    readonly runCommand?: typeof runCommandWithTimeout;
  },
): Promise<DesktopHostElevationStatus> {
  const execCommand = options?.runCommand ?? runCommandWithTimeout;
  const uninstallScript = buildWindowsServiceUninstallScript({
    binaryPath: resolveWindowsServiceBinaryTarget(),
    configPath: resolveWindowsServiceConfigPath(),
  });
  const encodedScript = Buffer.from(uninstallScript, "utf16le").toString("base64");

  const uninstallResult = await execCommand(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${encodedScript}'; exit $p.ExitCode`,
    ],
    { timeoutMs: 60_000, windowsHide: false },
  );
  const status = await getWindowsElevationStatus(execCommand);
  // Only delete the live client pipe token after uninstall actually succeeded
  // (or the service is confirmed absent) so cancelling UAC never bricks an
  // already-running elevation service.
  if (uninstallResult.exitCode === 0 || status.windowsServiceState === "not-installed") {
    if (userDataDir) {
      await NodeFS.promises
        .rm(resolveWindowsElevationPipeTokenPath(userDataDir), { force: true })
        .catch(() => {});
    }
    cachedWindowsPipeAuthToken = null;
  }
  if (uninstallResult.exitCode !== 0 && status.windowsServiceState !== "not-installed") {
    return {
      ...status,
      windowsServiceDetail:
        "Could not uninstall the Solla Windows Elevation Service. Confirm the Windows UAC prompt and try again.",
    };
  }
  return status;
}

export async function pollWindowsElevationPrompt(
  userDataDir: string,
): Promise<DesktopHostElevationDetectedPrompt | null> {
  const reply = await queryWindowsElevationPipe({ kind: "poll" }, 3_000, userDataDir);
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

export async function applyWindowsElevationPromptResponse(
  input: DesktopHostElevationApplyInput,
  userDataDir: string,
): Promise<DesktopHostElevationApplyResult> {
  const reply = await queryWindowsElevationPipe(
    {
      kind: "respond",
      promptId: input.promptId,
      decision: input.decision,
      ...(input.secret !== undefined ? { secret: input.secret } : {}),
    },
    5_000,
    userDataDir,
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
