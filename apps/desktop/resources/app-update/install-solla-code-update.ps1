param(
  [Parameter(Mandatory = $true)]
  [ValidateSet("Preflight", "Install")]
  [string]$Mode,

  [Parameter(Mandatory = $true)]
  [string]$Artifact,

  [Parameter(Mandatory = $true)]
  [string]$Target,

  [int]$WaitPid = 0,
  [int]$WaitBackendPid = 0,
  [string]$HealthUrl = "",
  [string]$LogPath = ""
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Start-DetachedProcess {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Path,

    [Parameter(Mandatory = $true)]
    [string]$Arguments
  )

  # Start-Process keeps the relaunched Electron process attached to this
  # PowerShell console. The console host then stays visible, and closing it
  # also closes Solla Code. CreateProcess with DETACHED_PROCESS gives the new
  # desktop root no inherited console while preserving the interactive user
  # and desktop of this updater process.
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

namespace SollaCode.Update
{
    public static class DetachedProcessLauncher
    {
        private const uint DETACHED_PROCESS = 0x00000008;
        private const uint CREATE_NEW_PROCESS_GROUP = 0x00000200;
        // Without it the app would inherit a low priority from this script.
        private const uint NORMAL_PRIORITY_CLASS = 0x00000020;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFO
        {
            public uint cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public uint dwX;
            public uint dwY;
            public uint dwXSize;
            public uint dwYSize;
            public uint dwXCountChars;
            public uint dwYCountChars;
            public uint dwFillAttribute;
            public uint dwFlags;
            public ushort wShowWindow;
            public ushort cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public uint dwProcessId;
            public uint dwThreadId;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool CreateProcessW(
            string applicationName,
            StringBuilder commandLine,
            IntPtr processAttributes,
            IntPtr threadAttributes,
            [MarshalAs(UnmanagedType.Bool)] bool inheritHandles,
            uint creationFlags,
            IntPtr environment,
            string currentDirectory,
            ref STARTUPINFO startupInfo,
            out PROCESS_INFORMATION processInformation);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool CloseHandle(IntPtr handle);

        public static int Start(string path, string arguments, string currentDirectory)
        {
            var startupInfo = new STARTUPINFO
            {
                cb = (uint)Marshal.SizeOf(typeof(STARTUPINFO))
            };
            var commandLine = new StringBuilder("\"" + path + "\" " + arguments);
            PROCESS_INFORMATION processInformation;
            var created = CreateProcessW(
                path,
                commandLine,
                IntPtr.Zero,
                IntPtr.Zero,
                false,
                DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | NORMAL_PRIORITY_CLASS,
                IntPtr.Zero,
                currentDirectory,
                ref startupInfo,
                out processInformation);
            if (!created)
            {
                throw new Win32Exception(
                    Marshal.GetLastWin32Error(),
                    "Could not start the detached Solla Code process.");
            }

            try
            {
                return unchecked((int)processInformation.dwProcessId);
            }
            finally
            {
                CloseHandle(processInformation.hThread);
                CloseHandle(processInformation.hProcess);
            }
        }
    }
}
'@

  $workingDirectory = Split-Path -Parent $Path
  return [SollaCode.Update.DetachedProcessLauncher]::Start($Path, $Arguments, $workingDirectory)
}

function Get-VerifiedArtifact {
  param(
    [string]$Path,
    [string]$TargetPath
  )

  $resolved = (Resolve-Path -LiteralPath $Path).Path
  $item = Get-Item -LiteralPath $resolved
  if ($item.PSIsContainer -or $item.Extension.ToLowerInvariant() -ne ".exe") {
    throw "The Windows update artifact must be a Solla Code NSIS .exe installer."
  }

  $stream = [System.IO.File]::OpenRead($resolved)
  try {
    if ($stream.Length -lt 2 -or $stream.ReadByte() -ne 0x4d -or $stream.ReadByte() -ne 0x5a) {
      throw "The update artifact is not a Windows executable."
    }
  }
  finally {
    $stream.Dispose()
  }

  $versionInfo = $item.VersionInfo
  $productName = [string]$versionInfo.ProductName
  $description = [string]$versionInfo.FileDescription
  if ($productName -notmatch "Solla Code" -and $description -notmatch "Solla Code") {
    throw "The executable is not a Solla Code installer."
  }

  $version = [string]$versionInfo.ProductVersion
  if ([string]::IsNullOrWhiteSpace($version)) {
    $version = [string]$versionInfo.FileVersion
  }
  if ([string]::IsNullOrWhiteSpace($version)) {
    throw "The update artifact does not report a product version."
  }

  $signature = Get-AuthenticodeSignature -LiteralPath $resolved
  $targetSignature = $null
  if (-not [string]::IsNullOrWhiteSpace($TargetPath) -and (Test-Path -LiteralPath $TargetPath -PathType Leaf)) {
    $targetSignature = Get-AuthenticodeSignature -LiteralPath $TargetPath
  }
  $targetIsSigned = $null -ne $targetSignature -and $targetSignature.Status -eq "Valid" -and $null -ne $targetSignature.SignerCertificate
  $allowUnsignedDevBuild = $null -ne $targetSignature -and $targetSignature.Status -eq "NotSigned"

  if ($targetIsSigned) {
    if ($signature.Status -ne "Valid" -or $null -eq $signature.SignerCertificate) {
      throw "The update artifact must carry a valid Authenticode signature matching the running Solla Code application (status: $($signature.Status))."
    }
    if ($signature.SignerCertificate.Thumbprint -ne $targetSignature.SignerCertificate.Thumbprint) {
      throw "The update artifact Authenticode signer does not match the running Solla Code application."
    }
  }
  elseif ($allowUnsignedDevBuild) {
    if ($signature.Status -ne "Valid" -and $signature.Status -ne "NotSigned") {
      throw "The update artifact has an invalid Authenticode signature status: $($signature.Status)."
    }
  }
  elseif ($signature.Status -ne "Valid") {
    throw "The update artifact must carry a valid Authenticode signature (status: $($signature.Status))."
  }

  return [pscustomobject]@{
    Path = $resolved
    Version = $version
    SignatureStatus = [string]$signature.Status
  }
}

function Assert-ProcessMatchesTarget {
  param(
    [Parameter(Mandatory = $true)]
    [int]$ProcessId,

    [Parameter(Mandatory = $true)]
    [string]$TargetPath,

    [Parameter(Mandatory = $true)]
    [string]$Role
  )

  $exePath = $null
  $procInfo = Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction SilentlyContinue
  if ($null -ne $procInfo -and -not [string]::IsNullOrWhiteSpace($procInfo.ExecutablePath)) {
    $exePath = [string]$procInfo.ExecutablePath
  }
  else {
    $proc = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if ($null -ne $proc) {
      try {
        $exePath = [string]$proc.Path
      }
      catch {
        $exePath = $null
      }
    }
  }
  if ([string]::IsNullOrWhiteSpace($exePath)) {
    throw "Could not verify executable path for the running Solla Code $Role process ($ProcessId)."
  }

  $normalizedExe = [System.IO.Path]::GetFullPath($exePath)
  $normalizedTarget = [System.IO.Path]::GetFullPath($TargetPath)
  $expectedDir = [System.IO.Path]::GetFullPath((Split-Path -Parent $TargetPath)).TrimEnd('\') + '\'
  if (
    -not $normalizedExe.Equals($normalizedTarget, [System.StringComparison]::OrdinalIgnoreCase) -and
    -not $normalizedExe.StartsWith($expectedDir, [System.StringComparison]::OrdinalIgnoreCase)
  ) {
    throw "Refusing to wait on $Role process $ProcessId ($normalizedExe) because it does not belong to $TargetPath."
  }
}

if ($Mode -eq "Preflight") {
  $verified = Get-VerifiedArtifact -Path $Artifact -TargetPath $Target
  [pscustomobject]@{
    platform = "win32"
    artifactKind = "nsis"
    version = $verified.Version
    productName = "Solla Code"
    signatureStatus = $verified.SignatureStatus
  } | ConvertTo-Json -Compress
  exit 0
}

if ($WaitPid -le 1 -or $WaitBackendPid -le 1 -or [string]::IsNullOrWhiteSpace($HealthUrl) -or [string]::IsNullOrWhiteSpace($LogPath)) {
  throw "Install mode requires WaitPid, WaitBackendPid, HealthUrl, and LogPath."
}
if (-not [System.IO.Path]::IsPathRooted($Target) -or [System.IO.Path]::GetExtension($Target).ToLowerInvariant() -ne ".exe") {
  throw "The running Solla Code executable target is invalid."
}

$stageDir = Join-Path ([System.IO.Path]::GetTempPath()) "solla-code-update-$([guid]::NewGuid())"
New-Item -ItemType Directory -Path $stageDir -Force | Out-Null
$stagedArtifact = Join-Path $stageDir ([System.IO.Path]::GetFileName($Artifact))

Start-Transcript -Path $LogPath -Append | Out-Null
try {
  Write-Output "Windows updater process $PID started."
  Copy-Item -LiteralPath $Artifact -Destination $stagedArtifact -Force
  $verified = Get-VerifiedArtifact -Path $stagedArtifact -TargetPath $Target
  $verifiedHash = (Get-FileHash -LiteralPath $verified.Path -Algorithm SHA256).Hash
  Write-Output "Installing Solla Code $($verified.Version) from staged artifact $($verified.Path)"

  # Give the MCP response time to flush before closing the process that served it.
  Start-Sleep -Seconds 3
  $desktop = Get-Process -Id $WaitPid -ErrorAction Stop
  Assert-ProcessMatchesTarget -ProcessId $WaitPid -TargetPath $Target -Role "desktop"
  # The desktop backend intentionally runs Electron as Node. Never leak that
  # flag into the GUI processes started below.
  Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue

  # Closing the window only puts Solla Code in the tray, and a window already
  # there has no handle to close. A second launch with this argument asks the
  # running copy to quit properly.
  $null = Start-DetachedProcess -Path $Target -Arguments "--solla-quit"
  if (-not $desktop.WaitForExit(120000)) {
    throw "Solla Code did not close within 120 seconds; the installer was not started."
  }

  # The backend that served the MCP request must be gone before installation,
  # otherwise its stale listener could be mistaken for the replacement app.
  $backend = Get-Process -Id $WaitBackendPid -ErrorAction SilentlyContinue
  if ($null -ne $backend) {
    Assert-ProcessMatchesTarget -ProcessId $WaitBackendPid -TargetPath $Target -Role "backend"
    if (-not $backend.WaitForExit(120000)) {
      throw "The Solla Code backend did not close within 120 seconds; the installer was not started."
    }
  }

  $currentHash = (Get-FileHash -LiteralPath $verified.Path -Algorithm SHA256).Hash
  if ($currentHash -ne $verifiedHash) {
    throw "The staged Solla Code installer changed before execution; aborting update."
  }
  $installer = Start-Process -FilePath $verified.Path -ArgumentList "/S" -Wait -PassThru
  if ($installer.ExitCode -ne 0) {
    # A failed silent update (for example, the old version's files were still
    # in use) leaves the installed version in place. Reopen it instead of
    # leaving Solla Code closed with no message.
    $reopened = ""
    if (Test-Path -LiteralPath $Target -PathType Leaf) {
      $null = Start-DetachedProcess -Path $Target -Arguments "--auto-resume"
      $reopened = " Reopened the installed version."
    }
    throw "The Solla Code installer exited with code $($installer.ExitCode).$reopened"
  }
  if (-not (Test-Path -LiteralPath $Target -PathType Leaf)) {
    throw "The Solla Code installer completed but the application executable is missing."
  }

  # The marker tells the relaunched app it is being health-checked, so it
  # leaves a database compaction scheduled from Settings for the next start
  # instead of spending minutes on it before answering.
  $launchMarker = "--solla-update-launch=$([guid]::NewGuid())"
  $launchedPid = Start-DetachedProcess -Path $Target -Arguments "--auto-resume $launchMarker"
  Write-Output "Started detached Solla Code process $launchedPid."

  # URLs to health-check this launch on: one per TCP port its backend listens
  # on, or the requesting app's URL until a listener shows up. The update need
  # not reuse the requesting app's port: after a crash the previous backend can
  # hold the preferred port for a moment, so the relaunched app runs on the next
  # one and passes that URL, and the update then opens the freed preferred port.
  function Get-LaunchHealthUrls {
    $urls = @()
    try {
      $backends = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $launchedPid" -ErrorAction Stop |
          Where-Object { $_.CommandLine -like "*apps?server?dist?bin.mjs*" })
      foreach ($backend in $backends) {
        foreach ($listener in @(Get-NetTCPConnection -State Listen -OwningProcess $backend.ProcessId -ErrorAction SilentlyContinue)) {
          $urls += "http://127.0.0.1:$($listener.LocalPort)/"
        }
      }
    }
    catch {
      # Discovery is best effort; the requesting app's URL still applies.
    }
    if ($urls.Count -eq 0) {
      return @($HealthUrl)
    }
    return @($urls | Select-Object -Unique)
  }

  $healthy = $false
  for ($attempt = 0; $attempt -lt 120; $attempt += 1) {
    foreach ($url in @(Get-LaunchHealthUrls)) {
      try {
        $response = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 2
        if ($response.StatusCode -ge 200 -and $response.StatusCode -lt 400) {
          $healthy = $true
          $HealthUrl = $url
          break
        }
      }
      catch {
        # The listener is expected to be absent while Electron and the backend start.
      }
    }
    if ($healthy) {
      break
    }
    Start-Sleep -Seconds 1
  }
  if (-not $healthy) {
    throw "The updated Solla Code app did not become healthy within 120 seconds."
  }

  Write-Output "Solla Code $($verified.Version) is healthy at $HealthUrl"
}
finally {
  Stop-Transcript | Out-Null
  if (Test-Path -LiteralPath $stageDir) {
    Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

exit 0
