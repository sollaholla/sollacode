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

# --- Installer runs: bounded wait, exact installer tree, file holders ---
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

function New-ProcessInfo($Id, $ParentId, $StartSeconds, $Name = 'x.exe', $Path = $null) {
  [pscustomobject]@{
    ProcessId = $Id
    ParentProcessId = $ParentId
    CreationDate = [datetime]::MinValue.AddSeconds($StartSeconds)
    Name = $Name
    ExecutablePath = $Path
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
function Get-InstallFileHolderSummary { 'none' }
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

# Only helpers whose executable lives in the install folder are stopped.
$installDir = 'C:\Example'
$script:processes = @(
  New-ProcessInfo 200 1 10 't3-resource-monitor.exe' "$installDir\resources\resource-monitor\t3-resource-monitor.exe"
  New-ProcessInfo 201 1 10 'claude.exe' 'C:\Users\me\.local\bin\claude.exe'
  New-ProcessInfo 202 1 10 'sibling.exe' 'C:\ExampleOther\sibling.exe'
)
$script:stopped = @()
$script:elapsed = 0
Stop-InstallDirectoryProcesses
if (($script:stopped -join ',') -ne '200') {
  throw "Expected only the install-folder helper to stop, stopped [$script:stopped]"
}

# File holders: wait for release, name a persistent holder, tolerate a
# Restart Manager failure.
function Get-InstallFileHolders {
  if ($script:holderError) { throw 'rstrtmgr unavailable' }
  if ($script:elapsed -lt $script:releasedAt) { return @('Defender (PID 9, session 0)') }
  @()
}
$script:holderError = $false
$script:elapsed = 0
$script:releasedAt = 4000
Wait-InstallFilesReleased
if ($script:elapsed -ne 4000) { throw "Expected release after 4000 ms, waited $script:elapsed ms" }

$script:elapsed = 0
$script:releasedAt = [double]::MaxValue
Assert-Throws { Wait-InstallFilesReleased } 'still in use by: Defender \(PID 9, session 0\)'
if ($script:elapsed -lt 60000 -or $script:elapsed -gt 62000) { throw "Expected a 60 s wait, waited $script:elapsed ms" }

$script:holderError = $true
$script:elapsed = 0
$WarningPreference = 'SilentlyContinue'
Wait-InstallFilesReleased
if ($script:elapsed -ne 0) { throw 'A failed holder check should not delay the install' }
