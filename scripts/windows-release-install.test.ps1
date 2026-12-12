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
