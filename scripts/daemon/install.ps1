[CmdletBinding(DefaultParameterSetName='Enroll')]
param(
    [Parameter(Mandatory=$true, ParameterSetName='Enroll', Position=0)][string]$Hub,
    [Parameter(Mandatory=$true, ParameterSetName='Enroll', Position=1)]
    [Parameter(Mandatory=$true, ParameterSetName='PrepareRegistry')][string]$Id,
    [Parameter(Mandatory=$true, ParameterSetName='Enroll', Position=2)][string]$Token,
    [Parameter(Mandatory=$true, ParameterSetName='PrepareRegistry')][switch]$PrepareCliRegistry
)
$ErrorActionPreference = 'Stop'
if ($Id -cnotmatch '^[a-z0-9_-]{1,64}$' -or (!$PrepareCliRegistry -and ($Hub -cnotmatch '^https://[A-Za-z0-9.:\[\]-]+$' -or $Token -cnotmatch '^[0-9a-f]{64}$'))) {
    throw 'Invalid enrollment command.'
}
if ($PSVersionTable.PSEdition -ne 'Desktop') { throw 'Run in Windows PowerShell 5.1.' }
if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { throw 'The Windows installer requires x86-64 PowerShell.' }
if (!$PrepareCliRegistry) {
    $npm = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue
    if (!$npm) { throw 'npm is required for terminal authentication. Install Node.js with npm, then run the installation command again.' }
}
$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Open Windows PowerShell as Administrator and run the installation command again.'
}

function Invoke-NativeChecked([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program failed with exit code $LASTEXITCODE." }
}

if ($Id -eq 'daemon-instances') { throw 'This ID is reserved for the daemon registry.' }
$service = "CanopusDaemon_$Id"
$parent = Join-Path $env:ProgramData 'CanopusDaemon'
$registry = Join-Path $parent 'daemon-instances'
$root = Join-Path $parent $Id
$binaryDir = Join-Path $root 'bin'
$dataDir = Join-Path $root 'data'
$launcher = Join-Path $binaryDir 'service.exe'
$artifact = 'canopus-windows-x86_64.exe'
$daemon = Join-Path $binaryDir $artifact

if ($PrepareCliRegistry) {
    $null = Get-Service -Name $service -ErrorAction Stop
}

New-Item -ItemType Directory -Path $parent -Force | Out-Null
if ((Get-Item -LiteralPath $parent).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected reparse point at the service root.' }
Invoke-NativeChecked icacls.exe @($parent, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-32-545:(X)')
New-Item -ItemType Directory -Path $registry -Force | Out-Null
if ((Get-Item -LiteralPath $registry).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected reparse point at the daemon registry.' }
Invoke-NativeChecked icacls.exe @($registry, '/grant:r', '*S-1-5-32-545:(OI)(CI)RX')
if ($PrepareCliRegistry) {
    $sid = (New-Object Security.Principal.NTAccount("NT SERVICE\$service")).Translate([Security.Principal.SecurityIdentifier]).Value
    Invoke-NativeChecked icacls.exe @($registry, '/grant:r', "*${sid}:(OI)(CI)M")
    Write-Output "CLI registry prepared for $service."
    return
}
New-Item -ItemType Directory -Path $root -Force | Out-Null
if ((Get-Item -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected reparse point at the instance root.' }
$lock = [IO.File]::Open((Join-Path $root 'install.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
try {
    if (Test-Path -LiteralPath (Join-Path $dataDir 'registered')) { throw 'This daemon instance is already registered.' }
    New-Item -ItemType Directory -Path $binaryDir,$dataDir -Force | Out-Null
    foreach ($dir in @($binaryDir, $dataDir)) {
        if ((Get-Item -LiteralPath $dir).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected reparse point at the instance directory.' }
    }
    $instanceConfig = Join-Path $dataDir 'instance.json'
    if (!(Test-Path -LiteralPath $instanceConfig)) {
        $worktreeRoot = Join-Path $dataDir 'worktrees'
        New-Item -ItemType Directory -Path $worktreeRoot -Force | Out-Null
        $json = @{worktree_root = $worktreeRoot} | ConvertTo-Json -Compress
        [IO.File]::WriteAllText($instanceConfig, $json, (New-Object System.Text.UTF8Encoding($false)))
    }
    $tmp = Join-Path $root ('.install-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tmp | Out-Null
    try {
        $download = Join-Path $tmp $artifact
        $checksum = "$download.sha256"
        Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 180 -Uri "$Hub/daemon/v1/artifacts/$artifact" -OutFile $download
        Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 30 -Uri "$Hub/daemon/v1/artifacts/$artifact.sha256" -OutFile $checksum
        $digest = (Get-Content -LiteralPath $checksum -Raw).Trim()
        if ($digest -cnotmatch '^[0-9a-f]{64}$' -or (Get-FileHash -LiteralPath $download -Algorithm SHA256).Hash.ToLowerInvariant() -cne $digest) {
            throw 'The daemon artifact checksum does not match.'
        }
        Copy-Item -LiteralPath $download -Destination $daemon -Force
        $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue
        if ($npm -and $node) {
            $auth = Join-Path $binaryDir 'scripts/terminal-auth'
            New-Item -ItemType Directory -Path $auth -Force | Out-Null
            foreach ($file in @('pty.mjs', 'package.json', 'package-lock.json')) {
                $name = "terminal-auth-$file"
                $assetPath = Join-Path $tmp $name
                Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 180 -Uri "$Hub/daemon/v1/artifacts/$name" -OutFile $assetPath
                Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 30 -Uri "$Hub/daemon/v1/artifacts/$name.sha256" -OutFile "$assetPath.sha256"
                $digest = (Get-Content -LiteralPath "$assetPath.sha256" -Raw).Trim()
                if ($digest -cnotmatch '^[0-9a-f]{64}$' -or (Get-FileHash -LiteralPath $assetPath -Algorithm SHA256).Hash.ToLowerInvariant() -cne $digest) {
                    throw 'The terminal authentication artifact checksum does not match.'
                }
                Copy-Item -LiteralPath $assetPath -Destination (Join-Path $auth $file) -Force
            }
            Invoke-NativeChecked $npm.Source @('ci', '--prefix', $auth, '--omit=dev', '--no-audit', '--no-fund')
            [IO.File]::WriteAllText((Join-Path $auth 'node-path'), $node.Source)
        }
        $source = @'
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.ServiceProcess;
using System.Threading.Tasks;

public sealed class CanopusService : ServiceBase {
    private readonly string bin = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
    private Process child;
    private bool stopping;
    private readonly object gate = new object();

    public static void Main(string[] args) {
        ServiceBase.Run(new CanopusService { ServiceName = args[0], CanStop = true, CanShutdown = true });
    }

    protected override void OnStart(string[] args) {
        var data = Path.Combine(Path.GetDirectoryName(bin), "data");
        var info = new ProcessStartInfo {
            FileName = Path.Combine(bin, "canopus-windows-x86_64.exe"),
            Arguments = "daemon start --instance \"" + data + "\"",
            WorkingDirectory = data, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardOutput = true, RedirectStandardError = true
        };
        lock (gate) {
            stopping = false;
            child = new Process { StartInfo = info, EnableRaisingEvents = true };
            child.OutputDataReceived += (sender, e) => Log(data, e.Data);
            child.ErrorDataReceived += (sender, e) => Log(data, e.Data);
            child.Exited += (sender, e) => Task.Run(() => {
                int code;
                lock (gate) {
                    if (stopping) return;
                    code = child.ExitCode;
                }
                if (code != 0) Environment.Exit(code);
                Stop();
            });
            child.Start();
            child.BeginOutputReadLine();
            child.BeginErrorReadLine();
        }
    }

    private void Log(string data, string line) {
        if (line == null) return;
        lock (gate) {
            string path = Path.Combine(data, "service.log");
            try {
                if (File.Exists(path) && new FileInfo(path).Length > 1048576) {
                    File.Delete(path + ".1");
                    File.Move(path, path + ".1");
                }
                File.AppendAllText(path, DateTime.UtcNow.ToString("o") + " " + line + Environment.NewLine);
            } catch (IOException) {}
        }
    }

    protected override void OnShutdown() { OnStop(); }

    protected override void OnStop() {
        Process process;
        lock (gate) { stopping = true; process = child; }
        if (process == null) return;
        if (!process.HasExited) {
            var kill = new ProcessStartInfo {
                FileName = Path.Combine(Environment.SystemDirectory, "taskkill.exe"),
                Arguments = "/PID " + process.Id + " /T /F",
                UseShellExecute = false, CreateNoWindow = true
            };
            using (var killer = Process.Start(kill)) killer.WaitForExit(5000);
            if (!process.WaitForExit(3000) && !process.HasExited) process.Kill();
        }
        process.Dispose();
    }
}
'@
        $compiled = Join-Path $tmp 'service.exe'
        Add-Type -TypeDefinition $source -ReferencedAssemblies @('System.dll', 'System.Core.dll', 'System.ServiceProcess.dll') -OutputAssembly $compiled -OutputType ConsoleApplication
        Copy-Item -LiteralPath $compiled -Destination $launcher -Force
        $serviceCommand = '"' + $launcher + '" ' + $service
        if (!(Get-Service -Name $service -ErrorAction SilentlyContinue)) {
            New-Service -Name $service -BinaryPathName $serviceCommand -DisplayName "Canopus daemon ($Id)" -StartupType Manual | Out-Null
        }
        Invoke-NativeChecked sc.exe @('config', $service, 'obj=', "NT SERVICE\$service")
        Invoke-NativeChecked sc.exe @('sidtype', $service, 'unrestricted')
        Invoke-NativeChecked sc.exe @('failure', $service, 'reset=', '3600', 'actions=', 'restart/3000/restart/10000/restart/30000')
        $sid = (New-Object Security.Principal.NTAccount("NT SERVICE\$service")).Translate([Security.Principal.SecurityIdentifier]).Value
        Invoke-NativeChecked icacls.exe @($registry, '/grant:r', "*${sid}:(OI)(CI)M")
        Invoke-NativeChecked icacls.exe @($root, '/grant:r', "*${sid}:(RX)")
        Invoke-NativeChecked icacls.exe @($binaryDir, '/grant:r', "*${sid}:(OI)(CI)RX")
        Invoke-NativeChecked icacls.exe @($dataDir, '/grant:r', "*${sid}:(OI)(CI)M")

        $keyFile = Join-Path $tmp 'enroll.key'
        [IO.File]::WriteAllText($keyFile, $Token)
        Remove-Variable Token
        Invoke-NativeChecked $daemon @('daemon', 'enroll', '--instance', $dataDir, '--hub', $Hub, '--id', $Id, '--enroll-key-file', $keyFile)
        Remove-Item -LiteralPath $keyFile -Force
        Set-Service -Name $service -StartupType Automatic
        Start-Service -Name $service
        Write-Output "Canopus daemon $Id installed. Service: $service"
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force
    }
} finally {
    $lock.Dispose()
}
