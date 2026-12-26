[CmdletBinding()]
param(
  [ValidateSet('cooperative', 'activate', 'stop', 'unknown')]
  [string[]]$Scenarios = @('cooperative', 'activate', 'stop', 'unknown'),
  [switch]$RawJson
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$sourcePath = Join-Path $scriptDir 'Program.cs'
$verdictScript = Join-Path $scriptDir 'verdict.mjs'

$frameworkDir = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$csc = Join-Path $frameworkDir 'csc.exe'
$wpfDir = Join-Path $frameworkDir 'WPF'
$uiaClient = Join-Path $wpfDir 'UIAutomationClient.dll'
$uiaProvider = Join-Path $wpfDir 'UIAutomationProvider.dll'
$uiaTypes = Join-Path $wpfDir 'UIAutomationTypes.dll'
$windowsBase = Join-Path $wpfDir 'WindowsBase.dll'

foreach ($required in @($csc, $uiaClient, $uiaProvider, $uiaTypes, $windowsBase, $sourcePath, $verdictScript)) {
  if (-not (Test-Path -LiteralPath $required)) {
    throw "Required file not found: $required"
  }
}

$os = Get-CimInstance -ClassName Win32_OperatingSystem
$arch = $env:PROCESSOR_ARCHITECTURE
$sourceHash = (Get-FileHash -LiteralPath $sourcePath -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Output ("OS: {0} ({1}, {2})" -f $os.Caption.Trim(), $os.Version, $arch)
Write-Output ("Program.cs SHA-256: {0}" -f $sourceHash)

$buildDir = Join-Path ([System.IO.Path]::GetTempPath()) ("skydive-bg-uia-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $buildDir | Out-Null

try {
  $probeExe = Join-Path $buildDir 'probe.exe'
  & $csc /nologo /target:exe /optimize+ /warn:4 "/out:$probeExe" `
    /r:System.Windows.Forms.dll `
    /r:System.Drawing.dll `
    "/r:$uiaClient" `
    "/r:$uiaProvider" `
    "/r:$uiaTypes" `
    "/r:$windowsBase" `
    $sourcePath
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $probeExe)) {
    throw "Failed to compile $sourcePath (exit code $LASTEXITCODE)"
  }

  $reportFile = Join-Path $buildDir 'reports.jsonl'
  $failed = @()
  foreach ($scenario in $Scenarios) {
    $line = & $probeExe --run $scenario
    if ($LASTEXITCODE -ne 0) {
      throw "Probe failed for scenario '$scenario' (exit code $LASTEXITCODE)"
    }
    $text = ($line | Out-String).Trim()
    if (-not $text) {
      throw "Probe produced no output for scenario '$scenario'"
    }
    if ($RawJson) {
      Write-Output $text
    }
    Set-Content -LiteralPath $reportFile -Value $text -Encoding UTF8
    & node $verdictScript $reportFile
    if ($LASTEXITCODE -ne 0) {
      $failed += $scenario
    }
  }
  if ($failed.Count -gt 0) {
    Write-Error ("Probe scenarios failed isolation/expectation checks: {0}" -f ($failed -join ', '))
    exit 1
  }
} finally {
  Remove-Item -LiteralPath $buildDir -Recurse -Force -ErrorAction SilentlyContinue
}
