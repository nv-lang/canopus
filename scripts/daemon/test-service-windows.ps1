# Runs two disposable SCM services under distinct virtual service accounts.
$ErrorActionPreference = 'Stop'
$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run this isolated service test from elevated Windows PowerShell 5.1.'
}

function Native([string]$Command, [string[]]$Arguments) {
    & $Command @Arguments | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "$Command failed with exit code $LASTEXITCODE." }
}

function Await([scriptblock]$Predicate, [int]$Seconds = 25) {
    $until = [DateTime]::UtcNow.AddSeconds($Seconds)
    do {
        if (& $Predicate) { return }
        Start-Sleep -Milliseconds 200
    } while ([DateTime]::UtcNow -lt $until)
    throw 'Expected SCM state was not reached.'
}

$tag = [Guid]::NewGuid().ToString('N')
$testRoot = Join-Path $env:ProgramData "CanopusUpdateTest-$tag"
$services = @("CanopusTest358_${tag}_a", "CanopusTest358_${tag}_b")
New-Item -ItemType Directory -Path $testRoot | Out-Null
try {
    Native icacls.exe @($testRoot, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F')
    $stable = Join-Path $testRoot 'stable.exe'
    $crash = Join-Path $testRoot 'crash.exe'
    $ready = Join-Path $testRoot 'ready.exe'
    $hung = Join-Path $testRoot 'hung.exe'
    Add-Type -OutputType ConsoleApplication -OutputAssembly $stable -TypeDefinition @'
using System;
using System.IO;
using System.Threading;
public static class StableProbe {
    private static bool Denied(Action test) {
        try { test(); return false; } catch (UnauthorizedAccessException) { return true; }
    }
    public static int Main() {
        string data = Directory.GetCurrentDirectory();
        string bin = Environment.GetEnvironmentVariable("CANOPUS_DAEMON_UPDATE_BIN");
        string neighbor = File.ReadAllText(Path.Combine(data, "neighbor"));
        string neighborKey = Path.Combine(neighbor, "data", "identity.json");
        string neighborBin = Path.Combine(neighbor, "bin", "intrusion");
        bool denied = Denied(() => File.ReadAllText(neighborKey)) && Denied(() => File.WriteAllText(neighborBin, "no"));
        File.WriteAllText(Path.Combine(bin, "write-probe"), "own bin writable");
        File.WriteAllText(Path.Combine(data, "probe"), denied ? "isolated" : "unexpected access");
        while (!File.Exists(Path.Combine(bin, "update-request"))) Thread.Sleep(100);
        return 0;
    }
}
'@
    Add-Type -OutputType ConsoleApplication -OutputAssembly $crash -TypeDefinition @'
public static class CrashProbe {
    public static int Main() { return 17; }
}
'@
    Add-Type -OutputType ConsoleApplication -OutputAssembly $hung -TypeDefinition @'
using System.Threading;
public static class HungProbe {
    public static void Main() { Thread.Sleep(120000); }
}
'@
    Add-Type -OutputType ConsoleApplication -OutputAssembly $ready -TypeDefinition @'
using System;
using System.IO;
using System.Threading;
public static class ReadyProbe {
    public static void Main() {
        string bin = Environment.GetEnvironmentVariable("CANOPUS_DAEMON_UPDATE_BIN");
        string trial = Environment.GetEnvironmentVariable("CANOPUS_DAEMON_UPDATE_TRIAL");
        File.WriteAllText(Path.Combine(bin, "fixture-ready"), trial);
        File.Move(Path.Combine(bin, "fixture-ready"), Path.Combine(bin, "update-ready"));
        Thread.Sleep(120000);
    }
}
'@
    $supervisor = Join-Path $testRoot 'supervisor.exe'
    $source = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'service-windows.cs') -Raw
    Add-Type -TypeDefinition $source -ReferencedAssemblies @('System.dll', 'System.Core.dll', 'System.ServiceProcess.dll') -OutputAssembly $supervisor -OutputType ConsoleApplication

    foreach ($ServiceName in $services) {
        $instance = Join-Path $testRoot $ServiceName
        $bin = Join-Path $instance 'bin'
        $data = Join-Path $instance 'data'
        $launcher = Join-Path $instance 'service.exe'
        $neighbor = @($services | Where-Object { $_ -ne $ServiceName })[0]
        New-Item -ItemType Directory -Path $instance,$bin,$data | Out-Null
        Copy-Item -LiteralPath $supervisor -Destination $launcher
        Copy-Item -LiteralPath $stable -Destination (Join-Path $bin 'canopus-windows-x86_64.exe')
        [IO.File]::WriteAllText((Join-Path $data 'neighbor'), (Join-Path $testRoot $neighbor))
        [IO.File]::WriteAllText((Join-Path $data 'identity.json'), $ServiceName)
        New-Service -Name $ServiceName -BinaryPathName ('"' + $launcher + '" ' + $ServiceName) -StartupType Manual | Out-Null
        Native sc.exe @('config', $ServiceName, 'obj=', "NT SERVICE\$ServiceName")
        Native sc.exe @('sidtype', $ServiceName, 'unrestricted')
        Native sc.exe @('failure', $ServiceName, 'reset=', '60', 'actions=', 'restart/1000/restart/1000/restart/1000')
        Native sc.exe @('failureflag', $ServiceName, '1')
        $sid = (New-Object Security.Principal.NTAccount("NT SERVICE\$ServiceName")).Translate([Security.Principal.SecurityIdentifier]).Value
        Native icacls.exe @($testRoot, '/grant:r', "*${sid}:(X)")
        Native icacls.exe @($instance, '/grant:r', "*${sid}:(RX)")
        Native icacls.exe @($launcher, '/grant:r', "*${sid}:(RX)")
        Native icacls.exe @($bin, '/grant:r', "*${sid}:(OI)(CI)M")
        Native icacls.exe @($data, '/grant:r', "*${sid}:(OI)(CI)M")
    }
    foreach ($ServiceName in $services) { Start-Service -Name $ServiceName }
    foreach ($ServiceName in $services) {
        $probe = Join-Path $testRoot "$ServiceName/data/probe"
        Await { Test-Path -LiteralPath $probe }
        if ([IO.File]::ReadAllText($probe) -cne 'isolated') { throw 'Unexpected cross-instance access.' }
    }

    $a = $services[0]
    $b = $services[1]
    $bin = Join-Path $testRoot "$a/bin"
    $data = Join-Path $testRoot "$a/data"
    $result = Join-Path $bin 'update-result'
    $binary = Join-Path $bin 'canopus-windows-x86_64.exe'
    $original = (Get-FileHash -LiteralPath $binary).Hash
    $neighborPid = (Get-CimInstance Win32_Service -Filter "Name='$b'").ProcessId
    foreach ($TestBinary in @($crash, $hung, $ready)) {
        $before = (Get-CimInstance Win32_Service -Filter "Name='$a'").ProcessId
        $id = [Guid]::NewGuid().ToString('N') + $tag.Substring(0,16)
        $candidate = Join-Path $bin 'update-candidate'
        Copy-Item -LiteralPath $TestBinary -Destination $candidate
        $hash = (Get-FileHash -LiteralPath $candidate).Hash.ToLowerInvariant()
        $request = Join-Path $bin 'request.new'
        [IO.File]::WriteAllLines($request, @($id, $hash))
        [IO.File]::Move($request, (Join-Path $bin 'update-request'))
        Await { (Test-Path -LiteralPath $result) -and [IO.File]::ReadAllLines($result)[0] -eq $id } 65
        Await {
            $process = (Get-CimInstance Win32_Service -Filter "Name='$a'").ProcessId
            $process -gt 0 -and $process -ne $before
        }
        $expected = if ($TestBinary -eq $ready) { 'succeeded' } else { 'rolled_back' }
        $lines = [IO.File]::ReadAllLines($result)
        if ($lines[1] -cne $expected) { throw "Expected $expected. Got $($lines[1])." }
        $expectedHash = if ($TestBinary -eq $ready) { $hash.ToUpperInvariant() } else { $original }
        if ((Get-FileHash -LiteralPath $binary).Hash -cne $expectedHash) { throw 'Unexpected active binary.' }
    }
    if ([IO.File]::ReadAllText((Join-Path $data 'identity.json')) -cne $a) { throw 'Identity changed.' }
    if ((Get-CimInstance Win32_Service -Filter "Name='$b'").ProcessId -ne $neighborPid) { throw 'Neighbor restarted.' }
    Write-Output 'Windows SCM restart, ACL isolation, crash, readiness timeout and rollback: OK.'
} finally {
    foreach ($ServiceName in $services) {
        if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {
            Stop-Service -Name $ServiceName -ErrorAction SilentlyContinue
            Native sc.exe @('delete', $ServiceName)
        }
    }
    Remove-Item -LiteralPath $testRoot -Recurse -Force
}
