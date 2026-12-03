param(
  [string]$Config = (Join-Path $env:USERPROFILE '.canopus/config.json'),
  [string]$Program,
  [switch]$GcStats
)
$ErrorActionPreference = 'Stop'
$Config = [IO.Path]::GetFullPath($Config).Replace('\','/')
$instance = Split-Path -Parent $Config
# Packaging copies scripts/start-live.ps1 to start.ps1 at the kit root.
# Resolve assets from that layout even when another EXE is in scripts/.
$fromCheckout = $MyInvocation.MyCommand.Name -eq 'start-live.ps1'
$install = if ($fromCheckout) { Split-Path -Parent $PSScriptRoot } else { $PSScriptRoot }
if (!$Program) {
  $relativeProgram = if ($fromCheckout) { 'target/canopus.exe' } else { 'canopus.exe' }
  $Program = Join-Path $install $relativeProgram
}
$Program = [IO.Path]::GetFullPath($Program)
Set-Location -LiteralPath $install
$node = (Get-Command node.exe -ErrorAction Stop).Source
$state = Join-Path $instance 'state'
[void][IO.Directory]::CreateDirectory($state)
$lease = [IO.File]::Open((Join-Path $state 'hub-launcher.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
$app = $null
$catalog = $null
$probe = $null
$started = [DateTime]::UtcNow
$exitCode = 1
try {
  $stamp = $started.ToString('yyyyMMddTHHmmssfffZ')
  $logs = Join-Path $state "hub-$stamp"
  [void][IO.Directory]::CreateDirectory($logs)
  $gcLog = Join-Path $logs 'hub.gc.log'
  $stdoutLog = Join-Path $logs 'hub.stdout.log'
  $previousGcLog = $env:GC_LOG_FILE
  $previousGcStats = $env:GC_PRINT_STATS
  try {
    $env:GC_LOG_FILE = $gcLog
    if ($GcStats) { $env:GC_PRINT_STATS = '1' }
    $app = Start-Process -FilePath $Program -ArgumentList @('hub','start','--config',('"'+$Config+'"')) `
      -WorkingDirectory $install -WindowStyle Hidden -PassThru `
      -RedirectStandardOutput $stdoutLog `
      -RedirectStandardError (Join-Path $logs 'hub.stderr.log')
  } finally {
    $env:GC_LOG_FILE = $previousGcLog
    $env:GC_PRINT_STATS = $previousGcStats
  }

  # Start the probe only after this PID has announced its listener. A failed
  # bind must never cause the probe to contact another instance on that port.
  $port = 0
  $startupLog = Join-Path $logs 'hub.stderr.log'
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  while (!$app.HasExited -and [DateTime]::UtcNow -lt $deadline) {
    $ready = Select-String -LiteralPath $startupLog -Pattern 'listening on http://127[.]0[.]0[.]1:([0-9]+)/' |
      Select-Object -First 1
    if ($ready) {
      $port = [int]$ready.Matches[0].Groups[1].Value
      break
    }
    Start-Sleep -Milliseconds 200
  }
  if (!$port) { throw "Canopus did not announce a panel listener. See $startupLog." }

  $catalogScript = Join-Path $install 'scripts/native-acp-catalog.mjs'
  $probeScript = Join-Path $install 'scripts/hub-health-probe.mjs'
  $catalog = Start-Process -FilePath $node -ArgumentList @(('"'+$catalogScript+'"'),'--config',('"'+$Config+'"'),'--owner-pid',$app.Id) `
    -WorkingDirectory $install -WindowStyle Hidden -PassThru
  $probe = Start-Process -FilePath $node -ArgumentList @(('"'+$probeScript+'"'),$app.Id,$port,('"'+$instance+'"'),('"'+$gcLog+'"'),('"'+$stdoutLog+'"')) `
    -WorkingDirectory $install -WindowStyle Hidden -PassThru `
    -RedirectStandardError (Join-Path $logs 'probe.stderr.log')
  [ordered]@{ hub_pid = $app.Id; probe_pid = $probe.Id; started = $started.ToString('o'); port = $port } |
    ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $logs 'processes.json') -Encoding UTF8

  while (!$app.WaitForExit(2000)) {
    if ($probe -and $probe.HasExited) {
      Write-Warning "Canopus health probe exited with code $($probe.ExitCode); see $logs/probe.stderr.log."
      $probe = $null
    }
  }
  $exitCode = $app.ExitCode
  $gcFile = Get-Item -LiteralPath $gcLog -ErrorAction SilentlyContinue
  $entry = [ordered]@{
    time = [DateTime]::UtcNow.ToString('o')
    pid = $app.Id
    started = $started.ToString('o')
    exitCode = $exitCode
    gcLog = $gcLog
    gcLogModified = if ($gcFile) { $gcFile.LastWriteTimeUtc.ToString('o') } else { $null }
    gcTail = if ($exitCode -ne 0 -and $gcFile) { @(Get-Content -LiteralPath $gcLog -Tail 30) } else { @() }
  }
  $entry | ConvertTo-Json -Compress | Add-Content -LiteralPath (Join-Path $instance 'canopus-exit.jsonl') -Encoding UTF8
} finally {
  foreach ($child in @($probe, $catalog, $app)) {
    if ($child -and !$child.HasExited) {
      Stop-Process -InputObject $child -Force -ErrorAction SilentlyContinue
      [void]$child.WaitForExit(5000)
    }
  }
  $lease.Dispose()
}
exit $exitCode
