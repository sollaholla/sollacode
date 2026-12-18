param(
  [Parameter(Mandatory = $true)]
  [string]$InstallerPath,
  [Parameter(Mandatory = $true)]
  [string]$ExpectedVersion,
  [Parameter(Mandatory = $true)]
  [string]$ExpectedSha256,
  # Hashes of files every build changes, written by build-desktop-artifact.ts
  # --payload-manifest-out. ProductVersion alone cannot tell builds of one
  # version apart, so this is what proves the new payload was installed.
  [Parameter(Mandatory = $true)]
  [string]$PayloadManifestPath
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$appExecutable = Join-Path $env:LOCALAPPDATA 'Programs\solla-code\Solla Code.exe'
# Normal installs take a minute or two, including the old version's uninstall.
$installerTimeoutSeconds = 600

function Get-AppProcesses {
  @(
    Get-CimInstance Win32_Process |
      Where-Object { $_.ExecutablePath -eq $appExecutable }
  )
}

function Get-AppRoots {
  $processes = @(Get-AppProcesses)
  $processIds = @($processes | ForEach-Object { [int]$_.ProcessId })
  @($processes | Where-Object { $processIds -notcontains [int]$_.ParentProcessId })
}

function Stop-ExactAppProcesses {
  $captured = @(Get-AppProcesses)
  if ($captured.Count -eq 0) {
    return
  }

  foreach ($processInfo in $captured) {
    $process = Get-Process -Id ([int]$processInfo.ProcessId) -ErrorAction SilentlyContinue
    if ($null -ne $process -and $process.Path -eq $appExecutable -and $process.MainWindowHandle -ne 0) {
      $null = $process.CloseMainWindow()
    }
  }

  $gracefulDeadline = (Get-Date).AddSeconds(12)
  do {
    Start-Sleep -Milliseconds 250
    $remaining = @(Get-AppProcesses)
  } while ($remaining.Count -gt 0 -and (Get-Date) -lt $gracefulDeadline)

  # A busy Electron root can finish exiting during the minute previously
  # spent restoring the old version. Give it that time before failing.
  # Recheck for replacements halfway through, without killing a draining
  # process twice or letting restarts extend the deadline indefinitely.
  $stopped = @{}
  for ($attempt = 0; $attempt -lt 2 -and $remaining.Count -gt 0; $attempt++) {
    foreach ($processInfo in $remaining) {
      $id = [int]$processInfo.ProcessId
      if ($stopped.ContainsKey($id) -and $stopped[$id] -eq $processInfo.CreationDate) {
        continue
      }
      $current = Get-CimInstance Win32_Process -Filter ("ProcessId = {0}" -f $id)
      if ($null -ne $current -and $current.ExecutablePath -eq $appExecutable -and
          $current.CreationDate -eq $processInfo.CreationDate) {
        try {
          Stop-Process -Id ([int]$current.ProcessId) -Force
          $stopped[$id] = $current.CreationDate
        } catch [Microsoft.PowerShell.Commands.ProcessCommandException] {
          if ($_.FullyQualifiedErrorId -notlike 'NoProcessFoundForGivenId,*') { throw }
        }
      }
    }

    $forcedDeadline = (Get-Date).AddSeconds(60)
    do {
      Start-Sleep -Milliseconds 250
      $remaining = @(Get-AppProcesses)
    } while ($remaining.Count -gt 0 -and (Get-Date) -lt $forcedDeadline)
  }
  if ($remaining.Count -gt 0) {
    $summary = @($remaining | ForEach-Object { "PID $($_.ProcessId)" }) -join '; '
    throw "Captured Solla Code processes did not stop: $summary"
  }
}

# Reads the build's payload manifest. Same rules as
# scripts/lib/windows-payload-manifest.ts; keep them in step. Windows
# PowerShell 5.1 compatible: it unwraps one-element arrays from ConvertFrom-Json.
function Read-PayloadManifest([string]$Path) {
  $file = Get-Item -LiteralPath $Path -ErrorAction Stop
  if ($file.Length -gt 16384) {
    throw "Windows payload manifest is too large: $Path"
  }
  try {
    $data = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
  } catch {
    throw "Windows payload manifest is not valid JSON: $Path"
  }
  # [pscustomobject] in a type test means [psobject], which a wrapped string
  # also is; ConvertFrom-Json objects are PSCustomObject.
  if ($data -isnot [System.Management.Automation.PSCustomObject]) {
    throw 'Windows payload manifest is not an object.'
  }
  # Windows PowerShell reads JSON integers as Int32, PowerShell 7 as Int64.
  $schemaVersion = $data.schemaVersion
  if (($schemaVersion -isnot [int] -and $schemaVersion -isnot [long]) -or $schemaVersion -ne 1) {
    throw "Windows payload manifest has schemaVersion $schemaVersion; expected 1."
  }
  # A JSON array property arrives as a list in both editions; @() keeps it whole.
  if ($data.files -isnot [System.Collections.IList]) {
    throw 'Windows payload manifest must list 1 to 16 files.'
  }
  $entries = @($data.files)
  if ($entries.Count -lt 1 -or $entries.Count -gt 16) {
    throw 'Windows payload manifest must list 1 to 16 files.'
  }
  $seen = @{}
  $files = @()
  for ($index = 0; $index -lt $entries.Count; $index++) {
    $entry = $entries[$index]
    if ($entry -isnot [System.Management.Automation.PSCustomObject]) {
      throw "Windows payload manifest entry $index is not an object."
    }
    $relative = $entry.path
    if ($relative -isnot [string] -or
        $relative -cnotmatch '\A[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*\z' -or
        @($relative.Split('/') | Where-Object { $_ -eq '.' -or $_ -eq '..' }).Count -gt 0) {
      throw "Windows payload manifest entry $index has an invalid path."
    }
    $hash = $entry.sha256
    if ($hash -isnot [string] -or $hash -cnotmatch '\A[0-9a-f]{64}\z') {
      throw "Windows payload manifest entry $index ($relative) has an invalid sha256."
    }
    # Hashtable keys are case-insensitive, like Windows paths.
    if ($seen.ContainsKey($relative)) {
      throw "Windows payload manifest lists $relative twice."
    }
    $seen[$relative] = $true
    $files += [pscustomobject]@{ Path = $relative; Sha256 = $hash }
  }
  $files
}

function Get-PayloadFileHash([string]$AppDirectory, [string]$RelativePath) {
  $filePath = Join-Path $AppDirectory $RelativePath
  if (-not (Test-Path -LiteralPath $filePath -PathType Leaf)) {
    return $null
  }
  (Get-FileHash -LiteralPath $filePath -Algorithm SHA256).Hash.ToLowerInvariant()
}

# Hashes of the payload files as installed, $null for a missing one. Used
# before the install to tell "left in place" apart from "some other build".
function Get-InstalledPayloadHashes([string]$AppDirectory, $Files) {
  $hashes = @{}
  foreach ($entry in @($Files)) {
    try {
      $hashes[$entry.Path] = Get-PayloadFileHash -AppDirectory $AppDirectory -RelativePath $entry.Path
    } catch {
      $hashes[$entry.Path] = $null
    }
  }
  $hashes
}

# Proves the installed files are this build's. The installer can exit 0 and
# leave the previous build in place, and the version check cannot see that.
function Assert-InstalledPayload([string]$AppDirectory, $Files, $PreviousHashes = @{}) {
  foreach ($entry in @($Files)) {
    $actual = Get-PayloadFileHash -AppDirectory $AppDirectory -RelativePath $entry.Path
    if ($null -eq $actual) {
      throw "Installed Solla Code payload is missing $($entry.Path)."
    }
    if ($actual -cne $entry.Sha256) {
      $cause = if ($null -ne $PreviousHashes[$entry.Path] -and $PreviousHashes[$entry.Path] -ceq $actual) {
        'It is unchanged since before the install, so the installer reported success but left the previous build in place.'
      } else {
        'The installer reported success but another build is installed.'
      }
      throw "Installed Solla Code payload does not match this build: $($entry.Path) is $actual, expected $($entry.Sha256). $cause ProductVersion is shared by every build of this version, so only these hashes tell them apart."
    }
  }
  @($Files | ForEach-Object { "$($_.Path)=$($_.Sha256)" })
}

function Get-InstallDirectory {
  $appExecutable.Substring(0, $appExecutable.LastIndexOf('\'))
}

# Names the processes holding installed files open, using Windows Restart
# Manager (what installers use to find them). Only runs after an install has
# failed: registering all ~10k installed files takes over a minute.
function Get-InstallFileHolders {
  $files = @(
    Get-ChildItem -LiteralPath (Get-InstallDirectory) -Recurse -File -Force -ErrorAction SilentlyContinue |
      ForEach-Object { $_.FullName }
  )
  if ($files.Count -eq 0) {
    return @()
  }
  if (-not ('SollaRestartManager' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using FILETIME = System.Runtime.InteropServices.ComTypes.FILETIME;

public static class SollaRestartManager {
  [StructLayout(LayoutKind.Sequential)]
  struct RM_UNIQUE_PROCESS { public int dwProcessId; public FILETIME ProcessStartTime; }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName;
    public int ApplicationType;
    public uint AppStatus;
    public uint TSSessionId;
    [MarshalAs(UnmanagedType.Bool)] public bool bRestartable;
  }

  const int ERROR_MORE_DATA = 234;

  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  static extern int RmStartSession(out uint session, int flags, string key);
  [DllImport("rstrtmgr.dll")]
  static extern int RmEndSession(uint session);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  static extern int RmRegisterResources(uint session, uint fileCount, string[] files,
    uint processCount, RM_UNIQUE_PROCESS[] processes, uint serviceCount, string[] services);
  [DllImport("rstrtmgr.dll")]
  static extern int RmGetList(uint session, out uint needed, ref uint count,
    [In, Out] RM_PROCESS_INFO[] info, ref uint rebootReasons);

  public static string[] Holders(string[] files) {
    uint session;
    int result = RmStartSession(out session, 0, Guid.NewGuid().ToString("N"));
    if (result != 0) throw new InvalidOperationException("RmStartSession failed: " + result);
    try {
      result = RmRegisterResources(session, (uint)files.Length, files, 0, null, 0, null);
      if (result != 0) throw new InvalidOperationException("RmRegisterResources failed: " + result);
      RM_PROCESS_INFO[] info = new RM_PROCESS_INFO[0];
      for (int attempt = 0; attempt < 5; attempt++) {
        uint needed;
        uint count = (uint)info.Length;
        uint reasons = 0;
        result = RmGetList(session, out needed, ref count, info, ref reasons);
        if (result == 0) {
          List<string> holders = new List<string>();
          for (int i = 0; i < count; i++) {
            holders.Add(info[i].strAppName + " (PID " + info[i].Process.dwProcessId + ", session " + info[i].TSSessionId + ")");
          }
          return holders.ToArray();
        }
        if (result != ERROR_MORE_DATA) break;
        info = new RM_PROCESS_INFO[needed];
      }
      throw new InvalidOperationException("RmGetList failed: " + result);
    } finally {
      RmEndSession(session);
    }
  }
}
'@
  }
  @([SollaRestartManager]::Holders([string[]]$files))
}

function Get-InstallFileHolderSummary {
  try {
    $holders = @(Get-InstallFileHolders)
  } catch {
    return "unknown ($($_.Exception.Message))"
  }
  if ($holders.Count -eq 0) {
    return 'none'
  }
  $holders -join '; '
}

# Stops a timed-out installer and the processes it started (the copied old
# uninstaller and its helpers). Children are matched by parent PID and a start
# time at or after their parent's, so a recycled PID never pulls in an
# unrelated process.
function Stop-InstallerTree([int]$RootProcessId) {
  $all = @(Get-CimInstance Win32_Process)
  $root = @($all | Where-Object { [int]$_.ProcessId -eq $RootProcessId })
  if ($root.Count -eq 0) {
    return @()
  }
  $tree = [System.Collections.Generic.List[object]]::new()
  $tree.Add($root[0])
  for ($index = 0; $index -lt $tree.Count; $index++) {
    $parent = $tree[$index]
    foreach ($child in $all) {
      if ([int]$child.ParentProcessId -eq [int]$parent.ProcessId -and
          [int]$child.ProcessId -ne [int]$parent.ProcessId -and
          $child.CreationDate -ge $parent.CreationDate -and
          -not $tree.Contains($child)) {
        $tree.Add($child)
      }
    }
  }
  foreach ($processInfo in $tree) {
    $current = Get-CimInstance Win32_Process -Filter ("ProcessId = {0}" -f [int]$processInfo.ProcessId)
    if ($null -ne $current -and $current.CreationDate -eq $processInfo.CreationDate) {
      try {
        Stop-Process -Id ([int]$current.ProcessId) -Force
      } catch [Microsoft.PowerShell.Commands.ProcessCommandException] {
        if ($_.FullyQualifiedErrorId -notlike 'NoProcessFoundForGivenId,*') { throw }
      }
    }
  }
  @($tree | ForEach-Object { "$($_.Name) (PID $($_.ProcessId))" })
}

# Waits for the installer process itself, for a bounded time. Start-Process
# -Wait waited for every descendant with no limit, so an installer stuck on a
# dialog in the non-interactive SSH session hung the release indefinitely.
function Invoke-SilentInstaller([string]$Path, [int]$TimeoutSeconds) {
  $installer = Start-Process -FilePath $Path -ArgumentList '/S' -PassThru
  # Windows PowerShell reports ExitCode only when the handle was opened before
  # the process exited.
  $null = $installer.Handle
  if (-not $installer.WaitForExit($TimeoutSeconds * 1000)) {
    try {
      $stopped = @(Stop-InstallerTree -RootProcessId ([int]$installer.Id)) -join '; '
    } catch {
      $stopped = "unknown ($($_.Exception.Message))"
    }
    throw "Windows installer did not finish within $TimeoutSeconds seconds, most likely waiting on a dialog nobody can see in this session. Stopped: $stopped. Install files held by: $(Get-InstallFileHolderSummary)"
  }
  if ($installer.ExitCode -ne 0) {
    throw "Windows installer exited with code $($installer.ExitCode). Install files held by: $(Get-InstallFileHolderSummary)"
  }
}

# WSL backend processes the app started (`wsl.exe -- node` runs the server from
# resources\app.asar.unpacked). A force-stopped app never shuts them down, and
# the Linux side can keep install files open through the WSL file share, which
# makes the old version's uninstall fail. Matched as descendants of app
# processes, each started at or after its parent, so a recycled PID never
# pulls in an unrelated process.
function Get-AppWslProcesses {
  $all = @(Get-CimInstance Win32_Process)
  $tree = [System.Collections.Generic.List[object]]::new()
  foreach ($processInfo in $all) {
    if ($processInfo.ExecutablePath -eq $appExecutable) {
      $tree.Add($processInfo)
    }
  }
  for ($index = 0; $index -lt $tree.Count; $index++) {
    $parent = $tree[$index]
    foreach ($child in $all) {
      if ([int]$child.ParentProcessId -eq [int]$parent.ProcessId -and
          [int]$child.ProcessId -ne [int]$parent.ProcessId -and
          $child.CreationDate -ge $parent.CreationDate -and
          -not $tree.Contains($child)) {
        $tree.Add($child)
      }
    }
  }
  @($tree | Where-Object { $_.Name -eq 'wsl.exe' })
}

function Stop-CapturedProcesses($Captured) {
  foreach ($processInfo in @($Captured)) {
    $current = Get-CimInstance Win32_Process -Filter ("ProcessId = {0}" -f [int]$processInfo.ProcessId)
    if ($null -ne $current -and $current.CreationDate -eq $processInfo.CreationDate) {
      try {
        Stop-Process -Id ([int]$current.ProcessId) -Force
      } catch [Microsoft.PowerShell.Commands.ProcessCommandException] {
        if ($_.FullyQualifiedErrorId -notlike 'NoProcessFoundForGivenId,*') { throw }
      }
    }
  }
}

# Closing the window only sends Solla Code to the tray, and a force-stop skips
# its shutdown (including stopping a WSL backend). A second launch with
# --solla-quit asks the running copy to quit properly. It must start in the
# signed-in session, where the running copy is.
function Request-AppQuit {
  if (@(Get-AppProcesses).Count -eq 0) {
    return
  }
  $quitTask = $null
  try {
    $quitTask = Start-InteractiveAppTask -Arguments '--solla-quit'
    $quitDeadline = (Get-Date).AddSeconds(45)
    do {
      Start-Sleep -Milliseconds 250
      $remaining = @(Get-AppProcesses)
    } while ($remaining.Count -gt 0 -and (Get-Date) -lt $quitDeadline)
    if ($remaining.Count -gt 0) {
      Write-Warning "Solla Code did not quit within 45 seconds; stopping it."
    }
  } catch {
    # Stop-ExactAppProcesses still stops the app; this only makes it graceful.
    Write-Warning "Could not ask Solla Code to quit: $($_.Exception.Message)"
  } finally {
    if ($null -ne $quitTask) {
      Remove-InteractiveAppTask -Task $quitTask
    }
  }
}

function Get-LocalHttpProbe {
  Add-Type -AssemblyName System.Net.Http
  $client = [System.Net.Http.HttpClient]::new()
  $client.Timeout = [TimeSpan]::FromSeconds(5)
  try {
    $response = $client.GetAsync(
      'http://127.0.0.1:3773/',
      [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead
    ).GetAwaiter().GetResult()
    try {
      $startupStage = $null
      [System.Collections.Generic.IEnumerable[string]]$headerValues = $null
      if ($response.Headers.TryGetValues('x-solla-startup-stage', [ref]$headerValues)) {
        $first = ($headerValues | Select-Object -First 1)
        if (-not [string]::IsNullOrWhiteSpace($first)) {
          $startupStage = $first.Trim()
        }
      }
      [pscustomobject]@{
        StatusCode = [int]$response.StatusCode
        StartupStage = $startupStage
        Error = $null
      }
    } finally {
      $response.Dispose()
    }
  } catch {
    $baseException = $_.Exception.GetBaseException()
    $errorMessage = if ($null -ne $baseException -and -not [string]::IsNullOrWhiteSpace($baseException.Message)) {
      $baseException.Message.Trim()
    } else {
      $_.Exception.Message.Trim()
    }
    [pscustomobject]@{
      StatusCode = 0
      StartupStage = $null
      Error = $errorMessage
    }
  } finally {
    $client.Dispose()
  }
}

function Get-LocalHttpStatus {
  (Get-LocalHttpProbe).StatusCode
}

function Get-DisplayDiagnostic {
  # Context only - do NOT read this as the cause. A monitor reporting OFF LINE
  # does make Chromium log "Unable to find a primary display" and kill its GPU
  # process, and that looks damning next to an empty process list. It is a red
  # herring: the app that quit ~1s after startup was quitting because dismissing
  # the "Connecting to WSL" splash read as the user closing the app (fixed
  # 0.1.409), and it now runs fine with the monitor still OFF LINE.
  #
  # When readiness fails, the process list and this line are both symptoms. The
  # cause is in the app's PROSE log, which goes to stdout - desktop.trace.ndjson
  # holds spans only, and a quit from the window-close handler opens no span.
  # Relaunch with Start-Process -RedirectStandardOutput/-RedirectStandardError
  # and read those instead of theorising from what is printed here.
  try {
    $monitors = @(Get-CimInstance Win32_DesktopMonitor -ErrorAction Stop)
  } catch {
    return "monitor state unavailable: $($_.Exception.Message)"
  }
  if ($monitors.Count -eq 0) {
    return "no monitor reported"
  }
  # Win32_DesktopMonitor Availability: 3 = running/full power, 8 = off line.
  $summary = @($monitors | ForEach-Object {
    $availability = $_.Availability
    $label = switch ($availability) {
      3 { "running" }
      8 { "OFF LINE" }
      default { "availability $availability" }
    }
    "$($_.Name): $label"
  }) -join '; '
  return $summary
}

function Get-ReadyState {
  $roots = @(Get-AppRoots)
  $explorerSessionIds = @(
    Get-Process -Name explorer -ErrorAction SilentlyContinue |
      Select-Object -ExpandProperty SessionId -Unique
  )
  $listenerProcessIds = @(
    Get-NetTCPConnection -State Listen -LocalPort 3773 -ErrorAction SilentlyContinue |
      Select-Object -ExpandProperty OwningProcess -Unique
  )
  $httpProbe = if ($listenerProcessIds.Count -eq 1) {
    Get-LocalHttpProbe
  } else {
    [pscustomobject]@{ StatusCode = 0; StartupStage = $null; Error = $null }
  }
  $httpStatus = [int]$httpProbe.StatusCode
  $httpStartupStage = $httpProbe.StartupStage
  $httpError = $httpProbe.Error
  $rootSessionId = if ($roots.Count -eq 1) { [int]$roots[0].SessionId } else { $null }
  $rootParent = if ($roots.Count -eq 1) {
    Get-CimInstance Win32_Process -Filter ("ProcessId = {0}" -f $roots[0].ParentProcessId) -ErrorAction SilentlyContinue
  } else {
    $null
  }
  $listenerProcess = if ($listenerProcessIds.Count -eq 1) {
    Get-CimInstance Win32_Process -Filter ("ProcessId = {0}" -f $listenerProcessIds[0]) -ErrorAction SilentlyContinue
  } else {
    $null
  }
  # The first unmet condition, so a failed check says what it waited for.
  $notReady =
    if ($roots.Count -ne 1) { "$($roots.Count) app roots" }
    elseif ($roots[0].CommandLine -notmatch '(?:^|\s)--auto-resume(?:\s|$)') { 'root without --auto-resume' }
    elseif ($explorerSessionIds -notcontains $rootSessionId) { 'root outside the desktop session' }
    elseif ($listenerProcessIds.Count -ne 1) { "$($listenerProcessIds.Count) listeners" }
    elseif ($null -eq $listenerProcess -or $listenerProcess.ExecutablePath -ne $appExecutable) { 'listener is not the app' }
    elseif ([int]$listenerProcess.ParentProcessId -ne [int]$roots[0].ProcessId) { 'listener is not a child of the root' }
    elseif ($httpStatus -eq 503 -and -not [string]::IsNullOrWhiteSpace($httpStartupStage)) { "HTTP 503 ($httpStartupStage)" }
    elseif ($httpStatus -eq 0 -and -not [string]::IsNullOrWhiteSpace($httpError)) { "HTTP 0 ($httpError)" }
    elseif ($httpStatus -ne 200) { "HTTP $httpStatus" }
    else { $null }
  $ready = $null -eq $notReady

  [pscustomobject]@{
    Ready = $ready
    NotReady = $notReady
    Roots = $roots
    RootParent = $rootParent
    RootSessionId = $rootSessionId
    ExplorerSessionIds = $explorerSessionIds
    ListenerProcessIds = $listenerProcessIds
    ListenerProcess = $listenerProcess
    HttpStatus = $httpStatus
    HttpStartupStage = $httpStartupStage
    HttpError = $httpError
  }
}

# Only extend readiness waiting when the exact installed root in the desktop
# session owns the single listener and explicitly reports long-running database
# startup maintenance via HTTP 503 + x-solla-startup-stage.
function Test-StartupMaintenanceInProgress($State) {
  if ($null -eq $State) { return $false }
  if (@($State.Roots).Count -ne 1) { return $false }
  if ($State.Roots[0].CommandLine -notmatch '(?:^|\s)--auto-resume(?:\s|$)') { return $false }
  if ($State.ExplorerSessionIds -notcontains $State.RootSessionId) { return $false }
  if (@($State.ListenerProcessIds).Count -ne 1) { return $false }
  if ($null -eq $State.ListenerProcess -or $State.ListenerProcess.ExecutablePath -ne $appExecutable) { return $false }
  if ([int]$State.ListenerProcess.ParentProcessId -ne [int]$State.Roots[0].ProcessId) { return $false }
  $State.HttpStatus -eq 503 -and $State.HttpStartupStage -in @('compacting-database', 'running-migrations')
}

function Wait-AppReady(
  [int]$BaseTimeoutSeconds = 120,
  [int]$MaintenanceMaxSeconds = 600,
  [int]$PostMaintenanceGraceSeconds = 60
) {
  $startedAt = Get-Date
  $deadline = $startedAt.AddSeconds($BaseTimeoutSeconds)
  $maxDeadline = $startedAt.AddSeconds($MaintenanceMaxSeconds)
  do {
    Start-Sleep -Milliseconds 500
    $state = Get-ReadyState
    if (-not $state.Ready -and (Test-StartupMaintenanceInProgress $state)) {
      $extended = (Get-Date).AddSeconds($PostMaintenanceGraceSeconds)
      if ($extended -gt $maxDeadline) { $extended = $maxDeadline }
      if ($extended -gt $deadline) { $deadline = $extended }
    }
  } while (-not $state.Ready -and (Get-Date) -lt $deadline)
  $state
}

function Format-ReadyStateDiagnostic($State) {
  $rootSummary = @($State.Roots | ForEach-Object {
    "PID $($_.ProcessId), session $($_.SessionId), parent $($_.ParentProcessId): $($_.CommandLine)"
  }) -join '; '
  $listenerSummary = if ($null -ne $State.ListenerProcess) {
    "PID $($State.ListenerProcess.ProcessId) (parent $($State.ListenerProcess.ParentProcessId), path $($State.ListenerProcess.ExecutablePath))"
  } else {
    $State.ListenerProcessIds -join ','
  }
  $httpDetails = @()
  if (-not [string]::IsNullOrWhiteSpace($State.HttpStartupStage)) {
    $httpDetails += "stage=$($State.HttpStartupStage)"
  }
  if (-not [string]::IsNullOrWhiteSpace($State.HttpError)) {
    $httpDetails += "error=$($State.HttpError)"
  }
  $httpSummary = if ($httpDetails.Count -gt 0) {
    "$($State.HttpStatus) ($($httpDetails -join ', '))"
  } else {
    "$($State.HttpStatus)"
  }
  "NotReady: $($State.NotReady); Roots: $rootSummary; Explorer sessions: $($State.ExplorerSessionIds -join ','); listeners: $listenerSummary; HTTP: $httpSummary"
}

function Start-InteractiveAppTask([string]$Arguments = '--auto-resume') {
  $taskService = New-Object -ComObject 'Schedule.Service'
  $taskService.Connect()
  $taskFolder = $taskService.GetFolder('\')
  $taskDefinition = $taskService.NewTask(0)
  $taskUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  $taskName = "T3CodeRelease-$([Guid]::NewGuid().ToString('N'))"

  # TASK_LOGON_INTERACTIVE_TOKEN ensures the app is created in the signed-in
  # desktop session instead of the transient OpenSSH service session.
  $taskDefinition.Principal.UserId = $taskUser
  $taskDefinition.Principal.LogonType = 3
  $taskDefinition.Principal.RunLevel = 0
  $taskDefinition.Settings.AllowDemandStart = $true
  $taskDefinition.Settings.DisallowStartIfOnBatteries = $false
  $taskDefinition.Settings.StopIfGoingOnBatteries = $false
  $taskDefinition.Settings.ExecutionTimeLimit = 'PT5M'

  $escapedExecutable = $appExecutable.Replace("'", "''")
  $escapedWorkingDirectory = (Split-Path -Parent $appExecutable).Replace("'", "''")
  $launchScript = "Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue; Start-Process -FilePath '$escapedExecutable' -ArgumentList '$Arguments' -WorkingDirectory '$escapedWorkingDirectory'"
  $encodedLaunchScript = [Convert]::ToBase64String(
    [Text.Encoding]::Unicode.GetBytes($launchScript)
  )
  $taskAction = $taskDefinition.Actions.Create(0)
  $taskAction.Path = Join-Path $PSHOME 'powershell.exe'
  $taskAction.Arguments = "-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand $encodedLaunchScript"

  # TASK_CREATE_OR_UPDATE = 6 and TASK_LOGON_INTERACTIVE_TOKEN = 3.
  $taskRegistered = $false
  try {
    $registeredTask = $taskFolder.RegisterTaskDefinition(
      $taskName,
      $taskDefinition,
      6,
      $taskUser,
      $null,
      3,
      $null
    )
    $taskRegistered = $true
    $null = $registeredTask.Run($null)
  } catch {
    if ($taskRegistered) {
      try {
        $taskFolder.DeleteTask($taskName, 0)
      } catch {
        Write-Warning "Could not remove failed release task ${taskName}: $($_.Exception.Message)"
      }
    }
    throw
  }

  [pscustomobject]@{
    Folder = $taskFolder
    Name = $taskName
  }
}

function Remove-InteractiveAppTask {
  param(
    [Parameter(Mandatory = $true)]
    $Task
  )

  try {
    $Task.Folder.DeleteTask($Task.Name, 0)
  } catch {
    Write-Warning "Could not remove temporary release task $($Task.Name): $($_.Exception.Message)"
  }
}

if (-not (Test-Path -LiteralPath $InstallerPath -PathType Leaf)) {
  throw "Windows installer is missing: $InstallerPath"
}
$installerSha = (Get-FileHash -LiteralPath $InstallerPath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($installerSha -ne $ExpectedSha256.ToLowerInvariant()) {
  throw "Windows installer SHA-256 mismatch: $installerSha"
}
# Validated before the app is stopped, so a bad manifest changes nothing.
$expectedPayload = @(Read-PayloadManifest $PayloadManifestPath)

# A failed update must not leave the machine without Solla Code. Stopping the
# app and then failing (processes slow to exit, an installer error) used to
# end the release with nothing running until someone relaunched it by hand.
function Restore-InstalledApp {
  $settleDeadline = (Get-Date).AddSeconds(60)
  do {
    if ((Get-LocalHttpStatus) -eq 200) {
      return
    }
    Start-Sleep -Milliseconds 500
  } while (@(Get-AppProcesses).Count -gt 0 -and (Get-Date) -lt $settleDeadline)
  if (@(Get-AppProcesses).Count -gt 0) {
    return
  }
  if (-not (Test-Path -LiteralPath $appExecutable -PathType Leaf)) {
    Write-Warning "Solla Code is not installed at $appExecutable; nothing to relaunch. Reinstall it on this machine."
    return
  }
  $restoreTask = $null
  try {
    $restoreTask = Start-InteractiveAppTask
    $null = Wait-AppReady
  } catch {
    Write-Warning "Could not relaunch the installed Solla Code: $($_.Exception.Message)"
  } finally {
    if ($null -ne $restoreTask) {
      Remove-InteractiveAppTask -Task $restoreTask
    }
  }
}

# Names the Vibe work this restart ends, from the restart-impact file the
# running server keeps in its state directory, so the deploy summary shows
# lost work. Display only: it never waits for, stops or looks up a process,
# and an unreadable file never delays or fails the install.
function Get-VibeRestartImpactPath {
  $base = if ($env:T3CODE_HOME) { $env:T3CODE_HOME } else { Join-Path $env:USERPROFILE '.solla-code' }
  Join-Path $base 'userdata\vibe-restart-impact.json'
}
function Format-VibeText($Value, [int]$Max) {
  # PowerShell 7 reads ISO timestamps in JSON as dates; 5.1 keeps strings.
  if ($Value -is [datetime]) { $Value = $Value.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'") }
  $text = ([string]$Value) -replace '[\x00-\x1f\x7f]+', ' '
  if ($text.Length -gt $Max) { $text = $text.Substring(0, $Max - 1) + '...' }
  $text
}
function Test-VibeLeftover($Entry) {
  # A leftover's chat has moved on, so its process is possibly orphaned rather
  # than running work. -eq $true would also match "true" and 1; only a JSON
  # boolean on a process row counts.
  $Entry.kind -eq 'process' -and $Entry.leftover -is [bool] -and $Entry.leftover
}
function Write-VibeRestartImpact([string]$Path) {
  try {
    $file = Get-Item -LiteralPath $Path -ErrorAction Stop
    if ($file.Length -gt 262144) { return 'Vibe restart impact: unavailable (file too large).' }
    $data = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
    $entries = @($data.entries | Where-Object { $null -ne $_ })
    $checked = Format-VibeText $data.checkedAt 40
    # The server rewrites the list every 5 minutes; an older one is from a server that stopped.
    $checkedAt = [datetime]::MinValue
    if (-not [datetime]::TryParse($checked, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal, [ref]$checkedAt) -or
        ([datetime]::UtcNow - $checkedAt).TotalMinutes -gt 10) {
      return "Vibe restart impact: unavailable (the list from $checked is out of date)."
    }
    if ($entries.Count -eq 0) { return "Vibe restart impact (checked $checked): no Vibe background tasks or detached worker processes running." }
    $leftovers = @($entries | Where-Object { Test-VibeLeftover $_ }).Count
    $running = $entries.Count - $leftovers
    $orphaned = "$leftovers possibly orphaned detached process(es)"
    $headline = if ($leftovers -eq 0) { "this restart ends $running running Vibe job(s)" }
      elseif ($running -eq 0) { "no running Vibe jobs, only $orphaned" }
      else { "this restart ends $running running Vibe job(s), plus $orphaned" }
    $lines = @("Vibe restart impact (checked $checked): " + $headline + ':')
    foreach ($entry in ($entries | Select-Object -First 64)) {
      $kind = if ($entry.kind -ne 'process') { 'background task' }
        elseif (Test-VibeLeftover $entry) { 'possibly orphaned detached process' }
        else { 'detached process' }
      $since = if ($entry.startedAt) { ', since ' + (Format-VibeText $entry.startedAt 40) } else { '' }
      $lines += ('- {0} chat of "{1}": {2} {3}{4}' -f (Format-VibeText $entry.role 16), (Format-VibeText $entry.itemTitle 160), $kind, (Format-VibeText $entry.label 120), $since)
    }
    $lines -join [Environment]::NewLine
  } catch [System.Management.Automation.ItemNotFoundException] {
    'Vibe restart impact: unavailable (no list from the running server).'
  } catch {
    'Vibe restart impact: unavailable (unreadable list).'
  }
}

try { Write-Output (Write-VibeRestartImpact (Get-VibeRestartImpactPath)) }
catch { Write-Output 'Vibe restart impact: unavailable.' }

# Diagnostic only: lets a mismatch say the old build was left in place.
$previousPayloadHashes = Get-InstalledPayloadHashes -AppDirectory (Get-InstallDirectory) -Files $expectedPayload

try {
  $wslProcesses = @(Get-AppWslProcesses)
  Request-AppQuit
  Stop-ExactAppProcesses
  # Normally gone with a graceful quit; stop what a forced stop left behind.
  Stop-CapturedProcesses $wslProcesses
  Invoke-SilentInstaller -Path $InstallerPath -TimeoutSeconds $installerTimeoutSeconds
} catch {
  Restore-InstalledApp
  throw
}

# A silent NSIS install should not launch the app, but older installer settings
# occasionally did. Settle and close only exact-path app processes before the
# one intentional interactive-session --auto-resume launch.
Start-Sleep -Seconds 3
Stop-ExactAppProcesses

# A failed check relaunches whatever is installed, as a failed install does,
# rather than leaving the machine with nothing running.
try {
  if (-not (Test-Path -LiteralPath $appExecutable -PathType Leaf)) {
    throw "Installed Solla Code executable is missing: $appExecutable"
  }
  $installedVersion = (Get-Item -LiteralPath $appExecutable).VersionInfo.ProductVersion
  if ($installedVersion -ne $ExpectedVersion -and $installedVersion -ne "$ExpectedVersion.0") {
    throw "Installed Solla Code version is $installedVersion; expected $ExpectedVersion"
  }
  $installedPayload = Assert-InstalledPayload -AppDirectory (Get-InstallDirectory) -Files $expectedPayload -PreviousHashes $previousPayloadHashes
} catch {
  Restore-InstalledApp
  throw
}

function Sync-SollaElevationService {
  $serviceName = 'SollaElevationService'
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    return 'skipped-not-admin'
  }
  $appDir = Split-Path -Parent $appExecutable
  $sourcePath = Join-Path $appDir 'resources\windows-elevation-service\SollaElevationService.cs'
  if (-not (Test-Path -LiteralPath $sourcePath -PathType Leaf)) {
    return 'source-missing'
  }
  $fwDir = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
  $cscPath = Join-Path $fwDir 'csc.exe'
  $wpfDir = Join-Path $fwDir 'WPF'
  if (-not (Test-Path -LiteralPath $cscPath -PathType Leaf)) {
    return 'csc-missing'
  }
  $targetDir = Join-Path $env:ProgramData 'Solla Code\windows-elevation-service'
  New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
  $binaryPath = Join-Path $targetDir 'SollaElevationService.exe'
  $stagedPath = Join-Path $targetDir 'SollaElevationService.staging.exe'
  $hashMarkerPath = Join-Path $targetDir 'SollaElevationService.cs.sha256'

  $sourceHash = (Get-FileHash -LiteralPath $sourcePath -Algorithm SHA256).Hash.ToLowerInvariant()
  $existing = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
  if ($null -ne $existing -and $existing.Status -eq 'Running' -and
      (Test-Path -LiteralPath $binaryPath -PathType Leaf) -and
      (Test-Path -LiteralPath $hashMarkerPath -PathType Leaf)) {
    $recordedHash = (Get-Content -LiteralPath $hashMarkerPath -Raw -Encoding UTF8).Trim().ToLowerInvariant()
    if ($recordedHash -ceq $sourceHash) {
      return 'unchanged-running'
    }
  }

  & $cscPath /nologo /target:exe /optimize+ /platform:x64 `
    /r:System.ServiceProcess.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll `
    "/r:$wpfDir\UIAutomationClient.dll" "/r:$wpfDir\UIAutomationTypes.dll" "/r:$wpfDir\WindowsBase.dll" `
    "/out:$stagedPath" $sourcePath | Out-Null
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $stagedPath -PathType Leaf)) {
    throw "Failed to compile SollaElevationService.cs (exit $LASTEXITCODE)."
  }

  $existing = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
  if ($null -ne $existing) {
    if ($existing.Status -ne 'Stopped') {
      & sc.exe stop $serviceName | Out-Null
      $stopDeadline = (Get-Date).AddSeconds(10)
      do {
        Start-Sleep -Milliseconds 150
        $existing = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
      } while ($null -ne $existing -and $existing.Status -ne 'Stopped' -and (Get-Date) -lt $stopDeadline)
    }
    & sc.exe delete $serviceName | Out-Null
    Start-Sleep -Milliseconds 300
  }

  Move-Item -LiteralPath $stagedPath -Destination $binaryPath -Force
  $null = New-Service -Name $serviceName -BinaryPathName "`"$binaryPath`"" -DisplayName 'Solla Code Elevation Service' -StartupType Automatic
  Start-Service -Name $serviceName
  $startDeadline = (Get-Date).AddSeconds(10)
  do {
    Start-Sleep -Milliseconds 200
    $svc = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
  } while (($null -eq $svc -or $svc.Status -ne 'Running') -and (Get-Date) -lt $startDeadline)
  if ($null -eq $svc -or $svc.Status -ne 'Running') {
    throw "$serviceName did not enter Running state."
  }
  Set-Content -LiteralPath $hashMarkerPath -Value $sourceHash -Encoding ASCII -NoNewline
  return 'running'
}

$elevationServiceStatus = 'skipped'
try {
  $elevationServiceStatus = Sync-SollaElevationService
} catch {
  $elevationServiceStatus = "error: $($_.Exception.Message)"
  Write-Warning "Could not sync SollaElevationService: $($_.Exception.Message)"
}

$interactiveTask = $null
try {
  $interactiveTask = Start-InteractiveAppTask
  $state = Wait-AppReady
  if (-not $state.Ready) {
    $displaySummary = Get-DisplayDiagnostic
    throw "Windows release did not become ready. $(Format-ReadyStateDiagnostic $state); displays: $displaySummary"
  }
} finally {
  if ($null -ne $interactiveTask) {
    Remove-InteractiveAppTask -Task $interactiveTask
  }
}

# A transient listener is not release proof. Let startup settle, then require
# several consecutive healthy samples. A single missed HTTP sample or one
# backend handoff should not fail an otherwise durable interactive launch.
# Each sample takes about a second, and up to five while a first launch after
# an install is still loading, so the window leaves room to recover from a
# missed sample late in it (a 30 s window failed a healthy launch that way).
Start-Sleep -Seconds 10
$stableDeadline = (Get-Date).AddSeconds(60)
$consecutiveStableChecks = 0
$missedStableChecks = 0
$missedReasons = @{}
do {
  $stableState = Get-ReadyState
  if ($stableState.Ready) {
    $consecutiveStableChecks++
  } else {
    $consecutiveStableChecks = 0
    $missedStableChecks++
    $missedReasons[$stableState.NotReady] = 1 + [int]$missedReasons[$stableState.NotReady]
  }
  if ($consecutiveStableChecks -lt 6) {
    Start-Sleep -Milliseconds 500
  }
} while ($consecutiveStableChecks -lt 6 -and (Get-Date) -lt $stableDeadline)
if ($consecutiveStableChecks -lt 6) {
  throw "Windows release lost its durable --auto-resume process or health check ($consecutiveStableChecks of 6 consecutive healthy samples, $missedStableChecks missed: $(@($missedReasons.Keys | ForEach-Object { "$_ x$($missedReasons[$_])" }) -join ', ')). $(Format-ReadyStateDiagnostic $stableState)"
}

[pscustomobject]@{
  ComputerName = $env:COMPUTERNAME
  InstalledVersion = $installedVersion
  Payload = @($installedPayload)
  RootProcessId = [int]$stableState.Roots[0].ProcessId
  RootParent = if ($null -eq $stableState.RootParent) { $null } else { $stableState.RootParent.Name }
  RootSessionId = [int]$stableState.RootSessionId
  ExplorerSessionIds = @($stableState.ExplorerSessionIds)
  ListenerProcessId = [int]$stableState.ListenerProcessIds[0]
  HttpStatus = $stableState.HttpStatus
  ElevationService = $elevationServiceStatus
  AutoResume = $true
  Stable = $true
} | ConvertTo-Json -Compress
