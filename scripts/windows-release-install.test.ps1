# Exercise the actual guard with a virtual clock and no access to live processes.
$ErrorActionPreference = 'Stop'
$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile(
  (Join-Path $PSScriptRoot 'windows-release-install.ps1'), [ref]$tokens, [ref]$parseErrors
)
if ($parseErrors.Count) { throw ($parseErrors -join "; ") }
foreach ($statement in $ast.EndBlock.Statements) {
  if ($statement -is [System.Management.Automation.Language.FunctionDefinitionAst]) {
    . ([scriptblock]::Create($statement.Extent.Text))
  }
}

$appExecutable = 'C:\Example\Solla Code.exe'
function Get-Date { [datetime]::MinValue.AddMilliseconds($script:elapsed) }
function Start-Sleep($Milliseconds) { $script:elapsed += $Milliseconds }
function Get-Process($Id) { return $null }
function Get-CimInstance($ClassName, $Filter) {
  if ($ClassName -ne 'Win32_Process') { throw 'Unexpected query' }
  if (-not $timeout -and $script:elapsed -ge $exitAt) { return }
  $processId = if ($script:elapsed -ge $replaceAt) { 22 } else { 11 }
  if ($Filter -and $Filter -ne "ProcessId = $processId") { throw 'Wrong PID lookup' }
  [pscustomobject]@{
    ProcessId = $processId
    CreationDate = if ($Filter -and $changedStart) { [datetime]::MaxValue } else { [datetime]::MinValue.AddSeconds($processId) }
    ExecutablePath = if ($Filter -and $recycled) { 'other.exe' } else { $appExecutable }
    CommandLine = 'private-argument'
  }
}
function Stop-Process($Id, [switch]$Force) {
  if (-not $Force -or $script:elapsed -lt 12000) { throw 'Incorrect forced stop' }
  $script:stopped += $Id
}

function Test-Shutdown($exitAt, $expected, $replaceAt = 999999, $recycled = $false, $timeout = $false, $changedStart = $false) {
  $script:elapsed = 0
  $script:stopped = @()
  try {
    Stop-ExactAppProcesses
    if ($timeout) { throw 'Allowed installation with a live process' }
  } catch {
    if (-not $timeout -or $_.Exception.Message -ne 'Captured Solla Code processes did not stop: PID 11') {
      throw
    }
  }
  if (($script:stopped -join ',') -ne $expected -or $script:elapsed -gt ($exitAt + 250) -or $script:elapsed -lt $exitAt) {
    throw "Expected stops [$expected] and exit at $exitAt ms, got [$script:stopped] at $script:elapsed ms"
  }
}

Test-Shutdown 0 ''
Test-Shutdown 500 ''
Test-Shutdown 12500 '11'
Test-Shutdown 95000 '11'
Test-Shutdown 95000 '11,22' -replaceAt 20000
Test-Shutdown 12500 '' -recycled $true
Test-Shutdown 12500 '' -changedStart $true
Test-Shutdown 132000 '11' -timeout $true

# --- Installer runs: bounded wait and the exact installer tree ---
function Assert-Throws([scriptblock]$Block, [string]$Pattern) {
  try {
    & $Block
  } catch {
    if ($_.Exception.Message -notmatch $Pattern) {
      throw "Expected an error matching '$Pattern', got: $($_.Exception.Message)"
    }
    return
  }
  throw "Expected an error matching '$Pattern'"
}

function New-ProcessInfo($Id, $ParentId, $StartSeconds, $Name) {
  [pscustomobject]@{
    ProcessId = $Id
    ParentProcessId = $ParentId
    CreationDate = [datetime]::MinValue.AddSeconds($StartSeconds)
    Name = $Name
  }
}

function Get-CimInstance($ClassName, $Filter) {
  if ($ClassName -ne 'Win32_Process') { throw 'Unexpected query' }
  $live = @($script:processes | Where-Object { $script:stopped -notcontains $_.ProcessId })
  if ($Filter) {
    if ($Filter -notmatch '^ProcessId = (\d+)$') { throw "Unexpected filter $Filter" }
    return $live | Where-Object { $_.ProcessId -eq [int]$Matches[1] }
  }
  $live
}
function Stop-Process($Id, [switch]$Force) {
  if (-not $Force) { throw 'Expected a forced stop' }
  $script:stopped += $Id
}
function Get-InstallFileHolders {
  if ($script:holderError) { throw 'rstrtmgr unavailable' }
  $script:holders
}
$script:holderError = $false
$script:holders = @()
function Start-Process($FilePath, $ArgumentList, [switch]$PassThru) {
  if ($ArgumentList -ne '/S' -or -not $PassThru) { throw 'Installer must run silently with -PassThru' }
  $installer = [pscustomobject]@{ Id = 100; Handle = 1; ExitCode = $script:installerExitCode }
  $installer | Add-Member ScriptMethod WaitForExit {
    param($Milliseconds)
    $script:waitedMs = $Milliseconds
    $script:installerFinishes
  }
  $installer
}

# The installer tree is the installer, its children started after it, and
# their children; a process reusing a child's PID with an older start is not.
$script:processes = @(
  New-ProcessInfo 100 1 50 'Solla-Code-x64.exe'
  New-ProcessInfo 101 100 60 'old-uninstaller.exe'
  New-ProcessInfo 102 101 61 'powershell.exe'
  New-ProcessInfo 103 100 10 'recycled.exe'
  New-ProcessInfo 104 7 70 'unrelated.exe'
)

$script:stopped = @()
$script:installerFinishes = $true
$script:installerExitCode = 0
Invoke-SilentInstaller -Path 'C:\stage\setup.exe' -TimeoutSeconds 600
if ($script:waitedMs -ne 600000 -or $script:stopped.Count -ne 0) {
  throw "Successful install waited $script:waitedMs ms and stopped [$script:stopped]"
}

$script:installerExitCode = 2
Assert-Throws { Invoke-SilentInstaller -Path 'C:\stage\setup.exe' -TimeoutSeconds 600 } 'exited with code 2\. Install files held by: none'
if ($script:stopped.Count -ne 0) { throw 'A finished installer must not stop processes' }

$script:installerFinishes = $false
Assert-Throws { Invoke-SilentInstaller -Path 'C:\stage\setup.exe' -TimeoutSeconds 600 } 'did not finish within 600 seconds.*old-uninstaller\.exe \(PID 101\)'
if (($script:stopped -join ',') -ne '100,101,102') {
  throw "Timed-out installer should stop exactly its tree, stopped [$script:stopped]"
}

# A failure names what holds the installed files, and a failed lookup never
# hides the installer's own error.
$script:installerFinishes = $true
$script:installerExitCode = 2
$script:holders = @('Example Indexer (PID 9, session 0)', 'Example Scanner (PID 10, session 1)')
Assert-Throws { Invoke-SilentInstaller -Path 'C:\stage\setup.exe' -TimeoutSeconds 600 } 'exited with code 2\. Install files held by: Example Indexer \(PID 9, session 0\); Example Scanner'
$script:holderError = $true
Assert-Throws { Invoke-SilentInstaller -Path 'C:\stage\setup.exe' -TimeoutSeconds 600 } 'exited with code 2\. Install files held by: unknown \(rstrtmgr unavailable\)'

# --- Graceful quit and the WSL backend ---
# Only wsl.exe descendants of app processes are captured; a recycled PID
# (started before its "parent") and unrelated wsl.exe processes are not.
function New-AppProcess($Id, $ParentId, $StartSeconds, $Name, $Path) {
  $info = New-ProcessInfo $Id $ParentId $StartSeconds $Name
  $info | Add-Member NoteProperty ExecutablePath $Path
  $info
}
$script:stopped = @()
$script:processes = @(
  New-AppProcess 300 1 10 'Solla Code.exe' $appExecutable
  New-AppProcess 301 300 20 'wsl.exe' 'C:\WINDOWS\System32\wsl.exe'
  New-AppProcess 302 300 21 'Solla Code.exe' $appExecutable
  New-AppProcess 303 302 22 'wsl.exe' 'C:\WINDOWS\System32\wsl.exe'
  New-AppProcess 304 300 5 'wsl.exe' 'C:\WINDOWS\System32\wsl.exe'
  New-AppProcess 305 1 30 'wsl.exe' 'C:\WINDOWS\System32\wsl.exe'
  New-AppProcess 306 300 25 'claude.exe' 'C:\Users\me\.local\bin\claude.exe'
)
$captured = @(Get-AppWslProcesses)
if ((@($captured | ForEach-Object ProcessId) -join ',') -ne '301,303') {
  throw "Expected the app's wsl.exe children 301,303, got [$(@($captured | ForEach-Object ProcessId) -join ',')]"
}
Stop-CapturedProcesses $captured
if (($script:stopped -join ',') -ne '301,303') { throw "Expected to stop 301,303, stopped [$script:stopped]" }

# Request-AppQuit launches --solla-quit in the signed-in session and waits
# for the app to exit; failure to launch only warns.
function Get-AppProcesses { @($script:processes | Where-Object { $_.ExecutablePath -eq $appExecutable -and $script:elapsed -lt $script:appExitAt }) }
function Start-InteractiveAppTask($Arguments) {
  if ($script:taskError) { throw 'task scheduler unavailable' }
  $script:taskArguments = $Arguments
  'quit-task'
}
function Remove-InteractiveAppTask($Task) { $script:removedTask = $Task }

$WarningPreference = 'SilentlyContinue'
$script:taskError = $false
$script:elapsed = 0
$script:appExitAt = 3000
$script:removedTask = $null
Request-AppQuit
if ($script:taskArguments -ne '--solla-quit' -or $script:removedTask -ne 'quit-task' -or $script:elapsed -ne 3000) {
  throw "Graceful quit used [$script:taskArguments], removed [$script:removedTask], waited $script:elapsed ms"
}

$script:elapsed = 0
$script:appExitAt = [double]::MaxValue
Request-AppQuit
if ($script:elapsed -lt 45000 -or $script:elapsed -gt 45500) { throw "Expected a 45 s quit wait, waited $script:elapsed ms" }

$script:taskError = $true
$script:elapsed = 0
$script:removedTask = $null
Request-AppQuit
if ($script:elapsed -ne 0 -or $null -ne $script:removedTask) { throw 'A failed quit request should fall through to the forced stop' }

$script:taskError = $false
$script:elapsed = 0
$script:appExitAt = 0
$script:taskArguments = $null
Request-AppQuit
if ($null -ne $script:taskArguments) { throw 'No quit request when the app is not running' }

# A failed tree stop keeps the timeout message.
function Stop-InstallerTree { throw 'CIM unavailable' }
$script:installerFinishes = $false
$script:holderError = $false
$script:holders = @()
Assert-Throws { Invoke-SilentInstaller -Path 'C:\stage\setup.exe' -TimeoutSeconds 600 } 'did not finish within 600 seconds.*Stopped: unknown \(CIM unavailable\)'

# --- Readiness names the first unmet condition ---
$script:readyRoots = @([pscustomobject]@{ ProcessId = 500; ParentProcessId = 1; SessionId = 1; CommandLine = '"C:\Example\Solla Code.exe" --auto-resume' })
$script:httpProbe = [pscustomobject]@{ StatusCode = 200; StartupStage = $null; Error = $null }
function Get-AppRoots { $script:readyRoots }
function Get-Process($Name) { [pscustomobject]@{ SessionId = 1 } }
function Get-NetTCPConnection { [pscustomobject]@{ OwningProcess = 501 } }
function Get-LocalHttpProbe { $script:httpProbe }
function Get-CimInstance($ClassName, $Filter) {
  if ($Filter -eq 'ProcessId = 501') { return [pscustomobject]@{ ProcessId = 501; ParentProcessId = 500; ExecutablePath = $appExecutable } }
  [pscustomobject]@{ ProcessId = 1; Name = 'svchost.exe' }
}
$state = Get-ReadyState
if (-not $state.Ready -or $null -ne $state.NotReady) { throw "Expected ready, got [$($state.NotReady)]" }
$script:httpProbe = [pscustomobject]@{ StatusCode = 0; StartupStage = $null; Error = 'The operation was canceled.' }
$state = Get-ReadyState
if ($state.Ready -or $state.NotReady -ne 'HTTP 0 (The operation was canceled.)') { throw "Expected 'HTTP 0 (The operation was canceled.)', got [$($state.NotReady)]" }
if ((Test-StartupMaintenanceInProgress $state)) { throw 'HTTP 0 must not count as startup maintenance' }
$diag = Format-ReadyStateDiagnostic $state
if ($diag -notmatch 'NotReady: HTTP 0 \(The operation was canceled\.\)' -or $diag -notmatch 'parent 500' -or $diag -notmatch 'error=The operation was canceled\.') {
  throw "Unexpected ready-state diagnostic: [$diag]"
}
$script:httpProbe = [pscustomobject]@{ StatusCode = 503; StartupStage = 'running-migrations'; Error = $null }
$state = Get-ReadyState
if ($state.Ready -or $state.NotReady -ne 'HTTP 503 (running-migrations)') { throw "Expected 'HTTP 503 (running-migrations)', got [$($state.NotReady)]" }
if (-not (Test-StartupMaintenanceInProgress $state)) { throw 'HTTP 503 with running-migrations should count as startup maintenance' }
$script:httpProbe = [pscustomobject]@{ StatusCode = 503; StartupStage = $null; Error = $null }
$state = Get-ReadyState
if ((Test-StartupMaintenanceInProgress $state)) { throw 'Generic HTTP 503 without maintenance header must not extend deadline' }
$script:readyRoots = @($script:readyRoots[0], $script:readyRoots[0])
$state = Get-ReadyState
if ($state.Ready -or $state.NotReady -ne '2 app roots') { throw "Expected '2 app roots', got [$($state.NotReady)]" }

# Wait-AppReady keeps the 120s deadline for unresponsive HTTP 0, extends up to
# 600s while verified startup maintenance (compacting-database / running-migrations)
# is active, and stops after the post-maintenance grace window if it stalls.
$script:readyRoots = @([pscustomobject]@{ ProcessId = 500; ParentProcessId = 1; SessionId = 1; CommandLine = '"C:\Example\Solla Code.exe" --auto-resume' })
$script:elapsed = 0
function Get-LocalHttpProbe { [pscustomobject]@{ StatusCode = 0; StartupStage = $null; Error = 'timeout' } }
$stalled = Wait-AppReady -BaseTimeoutSeconds 120 -MaintenanceMaxSeconds 600 -PostMaintenanceGraceSeconds 60
if ($stalled.Ready -or $script:elapsed -ne 120000) { throw "Expected 120s timeout on HTTP 0, got ready=$($stalled.Ready) elapsed=$($script:elapsed)" }

$script:elapsed = 0
function Get-LocalHttpProbe {
  if ($script:elapsed -lt 180000) {
    return [pscustomobject]@{ StatusCode = 503; StartupStage = 'running-migrations'; Error = $null }
  }
  if ($script:elapsed -lt 200000) {
    return [pscustomobject]@{ StatusCode = 503; StartupStage = $null; Error = $null }
  }
  [pscustomobject]@{ StatusCode = 200; StartupStage = $null; Error = $null }
}
$recovered = Wait-AppReady -BaseTimeoutSeconds 120 -MaintenanceMaxSeconds 600 -PostMaintenanceGraceSeconds 60
if (-not $recovered.Ready -or $script:elapsed -ne 200000) {
  throw "Expected recovery at 200s after running-migrations, got ready=$($recovered.Ready) elapsed=$($script:elapsed)"
}

$script:elapsed = 0
function Get-LocalHttpProbe {
  [pscustomobject]@{ StatusCode = 503; StartupStage = 'compacting-database'; Error = $null }
}
$capped = Wait-AppReady -BaseTimeoutSeconds 120 -MaintenanceMaxSeconds 600 -PostMaintenanceGraceSeconds 60
if ($capped.Ready -or $script:elapsed -ne 600000 -or $capped.NotReady -ne 'HTTP 503 (compacting-database)') {
  throw "Expected 600s maintenance cap, got ready=$($capped.Ready) elapsed=$($script:elapsed) notReady=$($capped.NotReady)"
}

# --- The restart-impact list is display only and never fails the install ---
$impactDir = Join-Path ([IO.Path]::GetTempPath()) ("vibe-impact-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $impactDir | Out-Null
try {
  $impactFile = Join-Path $impactDir 'vibe-restart-impact.json'
  $fresh = [datetime]::UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'")
  $missing = Write-VibeRestartImpact $impactFile
  if ($missing -notmatch 'unavailable \(no list') { throw "Expected missing list, got [$missing]" }
  Set-Content -LiteralPath $impactFile -Value '{ not json' -Encoding UTF8
  $broken = Write-VibeRestartImpact $impactFile
  if ($broken -notmatch 'unavailable \(unreadable') { throw "Expected unreadable list, got [$broken]" }
  Set-Content -LiteralPath $impactFile -Encoding UTF8 -Value ('{"version":1,"checkedAt":"' + $fresh + '","entries":[' +
    '{"role":"Builder","itemTitle":"Release\nbuild","kind":"process","label":"Unity (41)","pid":41,"startedAt":"2026-12-14T02:40:00.000Z"},' +
    '{"role":"Reviewer","itemTitle":"Docs","kind":"background-task","label":"Run tests","startedAt":null,"leftover":true},' +
    '{"role":"Advisor","itemTitle":"Docs","kind":"process","label":"adb (22)","startedAt":null,"leftover":"true"},' +
    '{"role":"Reviewer","itemTitle":"Old round","kind":"process","label":"gradle (20)","pid":20,"startedAt":null,"leftover":true}]}')
  $listed = Write-VibeRestartImpact $impactFile
  # Only the boolean on a process row marks a leftover; the other rows count as running.
  foreach ($expected in @(
      'this restart ends 3 running Vibe job(s), plus 1 possibly orphaned detached process(es):',
      'Builder chat of "Release build": detached process Unity (41), since 2026-12-14T02:40:00',
      'Reviewer chat of "Docs": background task Run tests',
      'Advisor chat of "Docs": detached process adb (22)',
      'Reviewer chat of "Old round": possibly orphaned detached process gradle (20)')) {
    if (-not $listed.Contains($expected)) { throw "Missing [$expected] in [$listed]" }
  }
  Set-Content -LiteralPath $impactFile -Encoding UTF8 -Value ('{"version":1,"checkedAt":"' + $fresh + '","entries":[' +
    '{"role":"Reviewer","itemTitle":"Old round","kind":"process","label":"gradle (20)","startedAt":null,"leftover":true}]}')
  $orphans = Write-VibeRestartImpact $impactFile
  foreach ($expected in @(
      'no running Vibe jobs, only 1 possibly orphaned detached process(es):',
      'Reviewer chat of "Old round": possibly orphaned detached process gradle (20)')) {
    if (-not $orphans.Contains($expected)) { throw "Missing [$expected] in [$orphans]" }
  }
  Set-Content -LiteralPath $impactFile -Encoding UTF8 -Value ('{"version":1,"checkedAt":"' + $fresh + '","entries":[]}')
  if ((Write-VibeRestartImpact $impactFile) -notmatch 'no Vibe background tasks') { throw 'Expected an empty list' }
  Set-Content -LiteralPath $impactFile -Encoding UTF8 -Value '{"version":1,"checkedAt":"2026-12-14T03:00:00.000Z","entries":[]}'
  if ((Write-VibeRestartImpact $impactFile) -notmatch 'out of date') { throw 'Expected a stale list to be refused' }
  Set-Content -LiteralPath $impactFile -Encoding UTF8 -Value ('x' * 262145)
  if ((Write-VibeRestartImpact $impactFile) -notmatch 'too large') { throw 'Expected the size bound' }
} finally {
  Remove-Item -LiteralPath $impactDir -Recurse -Force
}

# --- The installed payload must be this build's, not just this version's ---
$payloadDir = Join-Path ([IO.Path]::GetTempPath()) ("solla-payload-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $payloadDir | Out-Null
try {
  $appDir = Join-Path $payloadDir 'app'
  function Set-PayloadFile([string]$Relative, [string]$Content) {
    $target = Join-Path $appDir $Relative
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
    [IO.File]::WriteAllText($target, $Content)
  }
  function Get-TextSha256([string]$Content) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
      -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Content)) | ForEach-Object { $_.ToString('x2') })
    } finally {
      $sha.Dispose()
    }
  }
  $manifestFile = Join-Path $payloadDir 'windows-payload.json'
  function Read-TestManifest([string]$Json) {
    [IO.File]::WriteAllText($manifestFile, $Json)
    @(Read-PayloadManifest $manifestFile)
  }

  $payloadPaths = @(
    'resources/app.asar',
    'resources/app.asar.unpacked/apps/server/dist/bin.mjs',
    'resources/app.asar.unpacked/apps/server/dist/client/index.html'
  )
  function New-BuildManifest([string]$Build) {
    $entries = @($payloadPaths | ForEach-Object { '{"path":"' + $_ + '","sha256":"' + (Get-TextSha256 "$Build $_") + '"}' })
    '{"schemaVersion":1,"files":[' + ($entries -join ',') + ']}'
  }
  function Install-TestBuild([string]$Build) {
    foreach ($relative in $payloadPaths) { Set-PayloadFile $relative "$Build $relative" }
  }

  # A real install replaces every payload file and passes.
  Install-TestBuild 'old'
  $expected = Read-TestManifest (New-BuildManifest 'new')
  if ($expected.Count -ne 3 -or $expected[0].Path -ne 'resources/app.asar') { throw "Manifest read as [$($expected | Out-String)]" }
  $before = Get-InstalledPayloadHashes -AppDirectory $appDir -Files $expected
  Install-TestBuild 'new'
  $verified = @(Assert-InstalledPayload -AppDirectory $appDir -Files $expected -PreviousHashes $before)
  if ($verified.Count -ne 3 -or $verified[0] -ne "resources/app.asar=$(Get-TextSha256 'new resources/app.asar')") {
    throw "Expected the verified payload list, got [$($verified -join '; ')]"
  }

  # An installer that exits 0 but leaves the previous build fails, and says so.
  Install-TestBuild 'old'
  $before = Get-InstalledPayloadHashes -AppDirectory $appDir -Files $expected
  Assert-Throws { Assert-InstalledPayload -AppDirectory $appDir -Files $expected -PreviousHashes $before } `
    'does not match this build: resources/app\.asar is [0-9a-f]{64}, expected [0-9a-f]{64}\. It is unchanged since before the install'

  # A fresh app.asar over a stale unpacked server still fails.
  Set-PayloadFile 'resources/app.asar' 'new resources/app.asar'
  Assert-Throws { Assert-InstalledPayload -AppDirectory $appDir -Files $expected -PreviousHashes $before } `
    'resources/app\.asar\.unpacked/apps/server/dist/bin\.mjs is .*unchanged since before the install'

  # Some third build, or no record of the previous one, gets the neutral cause.
  Install-TestBuild 'other'
  Assert-Throws { Assert-InstalledPayload -AppDirectory $appDir -Files $expected -PreviousHashes $before } `
    'does not match this build: resources/app\.asar .*another build is installed'
  Assert-Throws { Assert-InstalledPayload -AppDirectory $appDir -Files $expected } 'another build is installed'

  # A missing file fails by name and has no previous hash.
  Install-TestBuild 'new'
  Remove-Item -LiteralPath (Join-Path $appDir 'resources/app.asar.unpacked/apps/server/dist/client/index.html')
  Assert-Throws { Assert-InstalledPayload -AppDirectory $appDir -Files $expected } 'payload is missing resources/app\.asar\.unpacked/apps/server/dist/client/index\.html'
  $missingBefore = Get-InstalledPayloadHashes -AppDirectory $appDir -Files $expected
  if ($null -ne $missingBefore['resources/app.asar.unpacked/apps/server/dist/client/index.html'] -or
      $missingBefore['resources/app.asar'] -ne (Get-TextSha256 'new resources/app.asar')) {
    throw "Unexpected pre-install hashes [$($missingBefore | Out-String)]"
  }

  # One entry survives Windows PowerShell's single-element unwrapping.
  $single = Read-TestManifest ('{"schemaVersion":1,"files":[{"path":"resources/app.asar","sha256":"' + ('a' * 64) + '"}]}')
  if ($single.Count -ne 1 -or $single[0].Sha256 -ne ('a' * 64)) { throw 'Expected one manifest entry' }

  # The manifest is untrusted input: the same rules as the TypeScript parser.
  $hash = 'a' * 64
  $rejected = @(
    @('{', 'not valid JSON'),
    @('"x"', 'not an object'),
    @('[]', 'not an object'),
    @('{"schemaVersion":2,"files":[{"path":"a","sha256":"' + $hash + '"}]}', 'schemaVersion 2'),
    @('{"schemaVersion":"1","files":[{"path":"a","sha256":"' + $hash + '"}]}', 'schemaVersion 1; expected'),
    @('{"schemaVersion":1,"files":[]}', '1 to 16 files'),
    @('{"schemaVersion":1,"files":{"path":"a","sha256":"' + $hash + '"}}', '1 to 16 files'),
    @('{"schemaVersion":1,"files":[' + ((1..17 | ForEach-Object { '{"path":"f' + $_ + '","sha256":"' + $hash + '"}' }) -join ',') + ']}', '1 to 16 files'),
    @('{"schemaVersion":1,"files":["resources/app.asar"]}', 'entry 0 is not an object'),
    @('{"schemaVersion":1,"files":[{"path":"resources/../x","sha256":"' + $hash + '"}]}', 'invalid path'),
    @('{"schemaVersion":1,"files":[{"path":"./resources","sha256":"' + $hash + '"}]}', 'invalid path'),
    @('{"schemaVersion":1,"files":[{"path":"/resources/app.asar","sha256":"' + $hash + '"}]}', 'invalid path'),
    @('{"schemaVersion":1,"files":[{"path":"C:/app.asar","sha256":"' + $hash + '"}]}', 'invalid path'),
    @('{"schemaVersion":1,"files":[{"path":"resources\\app.asar","sha256":"' + $hash + '"}]}', 'invalid path'),
    @('{"schemaVersion":1,"files":[{"path":"a","sha256":"' + $hash.ToUpperInvariant() + '"}]}', 'invalid sha256'),
    @('{"schemaVersion":1,"files":[{"path":"a","sha256":"ab"}]}', 'invalid sha256'),
    @('{"schemaVersion":1,"files":[{"path":"a\n","sha256":"' + $hash + '"}]}', 'invalid path'),
    @('{"schemaVersion":1,"files":[{"path":"a","sha256":"' + $hash + '\n"}]}', 'invalid sha256'),
    @('{"schemaVersion":1,"files":[{"path":"a/b","sha256":"' + $hash + '"},{"path":"A/B","sha256":"' + $hash + '"}]}', 'lists A/B twice'),
    @(('{"schemaVersion":1,"files":[{"path":"a","sha256":"' + $hash + '"}]}' + (' ' * 16384)), 'too large')
  )
  foreach ($case in $rejected) {
    $json = $case[0]
    Assert-Throws { Read-TestManifest $json } $case[1]
  }
  Assert-Throws { Read-PayloadManifest (Join-Path $payloadDir 'absent.json') } 'absent\.json'
} finally {
  Remove-Item -LiteralPath $payloadDir -Recurse -Force
}
