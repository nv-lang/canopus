[CmdletBinding(DefaultParameterSetName='Enroll')]
param(
    [Parameter(Mandatory=$true, ParameterSetName='Enroll', Position=0)]
    [Parameter(Mandatory=$true, ParameterSetName='PrepareUpdates')][string]$Hub,
    [Parameter(Mandatory=$true, ParameterSetName='Enroll', Position=1)]
    [Parameter(Mandatory=$true, ParameterSetName='PrepareRegistry')]
    [Parameter(Mandatory=$true, ParameterSetName='PrepareUpdates')][string]$Id,
    [Parameter(Mandatory=$true, ParameterSetName='Enroll', Position=2)][string]$Token,
    [Parameter(Mandatory=$true, ParameterSetName='PrepareRegistry')][switch]$PrepareCliRegistry,
    [Parameter(Mandatory=$true, ParameterSetName='PrepareUpdates')][switch]$PrepareUpdates
)
$ErrorActionPreference = 'Stop'
if ($Id -cnotmatch '^[a-z0-9_-]{1,64}$' -or (!$PrepareCliRegistry -and ($Hub -cnotmatch '^https://[A-Za-z0-9.:\[\]-]+$' -or (!$PrepareUpdates -and $Token -cnotmatch '^[0-9a-f]{64}$')))) {
    throw 'Invalid enrollment command.'
}
if ($PSVersionTable.PSEdition -ne 'Desktop') { throw 'Run in Windows PowerShell 5.1.' }
if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { throw 'The Windows installer requires x86-64 PowerShell.' }
$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Open Windows PowerShell as Administrator and run the installation command again.'
}

function Invoke-NativeChecked([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program failed with exit code $LASTEXITCODE." }
}

function Set-ServiceLauncher($ServiceInfo, [string]$CommandLine) {
    $changed = Invoke-CimMethod -InputObject $ServiceInfo -MethodName Change -Arguments @{ PathName = $CommandLine }
    if ($changed.ReturnValue -ne 0) { throw "Cannot change service command (Win32_Service code $($changed.ReturnValue))." }
}

if ($Id -eq 'daemon-instances') { throw 'This ID is reserved for the daemon registry.' }
$service = "CanopusDaemon_$Id"
$parent = Join-Path $env:ProgramData 'CanopusDaemon'
$registry = Join-Path $parent 'daemon-instances'
$root = Join-Path $parent $Id
$binaryDir = Join-Path $root 'bin'
$dataDir = Join-Path $root 'data'
$launcher = Join-Path $root 'service.exe'
$artifact = 'canopus-windows-x86_64.exe'
$daemon = Join-Path $binaryDir $artifact

if ($PrepareCliRegistry -or $PrepareUpdates) {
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
    $registered = Test-Path -LiteralPath (Join-Path $dataDir 'registered')
    if ($PrepareUpdates) {
        $legacyLauncher = Join-Path $binaryDir 'service.exe'
        $legacyCommand = '"' + $legacyLauncher + '" ' + $service
        $existing = Get-CimInstance Win32_Service -Filter "Name='$service'"
        if (!$registered -or $existing.PathName -cne $legacyCommand -or $existing.StartName -ine "NT SERVICE\$service") {
            throw 'Expected an installed virtual-account daemon without an update supervisor.'
        }
    } elseif ($registered) {
        throw 'This daemon instance is already registered.'
    }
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
        if (!$PrepareUpdates) { Copy-Item -LiteralPath $download -Destination $daemon -Force }
        $supervisor = Join-Path $tmp 'service-windows.cs'
        Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 30 -Uri "$Hub/daemon/v1/artifacts/service-windows.cs" -OutFile $supervisor
        Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 30 -Uri "$Hub/daemon/v1/artifacts/service-windows.cs.sha256" -OutFile "$supervisor.sha256"
        $expected = (Get-Content -LiteralPath "$supervisor.sha256" -Raw).Trim()
        if ($expected -cnotmatch '^[0-9a-f]{64}$' -or (Get-FileHash -LiteralPath $supervisor -Algorithm SHA256).Hash.ToLowerInvariant() -cne $expected) {
            throw 'The service supervisor checksum does not match.'
        }
        $source = Get-Content -LiteralPath $supervisor -Raw
        $compiled = Join-Path $tmp 'service.exe'
        Add-Type -TypeDefinition $source -ReferencedAssemblies @('System.dll', 'System.Core.dll', 'System.ServiceProcess.dll') -OutputAssembly $compiled -OutputType ConsoleApplication
        $serviceCommand = '"' + $launcher + '" ' + $service
        if ($PrepareUpdates) {
            $savedBinary = Join-Path $tmp 'previous.exe'
            $sid = (New-Object Security.Principal.NTAccount("NT SERVICE\$service")).Translate([Security.Principal.SecurityIdentifier]).Value
            Copy-Item -LiteralPath $daemon -Destination $savedBinary
            Stop-Service -Name $service
            try {
                Copy-Item -LiteralPath $compiled -Destination $launcher -Force
                Copy-Item -LiteralPath $download -Destination $daemon -Force
                Invoke-NativeChecked icacls.exe @($launcher, '/grant:r', "*${sid}:(RX)")
                Invoke-NativeChecked icacls.exe @($binaryDir, '/grant:r', "*${sid}:(OI)(CI)M")
                # The virtual account triggers the existing recovery policy by exiting
                # the service process. It needs no control rights on other services.
                Set-ServiceLauncher $existing $serviceCommand
                Start-Service -Name $service
            } catch {
                Stop-Service -Name $service -ErrorAction SilentlyContinue
                Set-ServiceLauncher $existing $legacyCommand
                Copy-Item -LiteralPath $savedBinary -Destination $daemon -Force
                Invoke-NativeChecked icacls.exe @($binaryDir, '/grant:r', "*${sid}:(OI)(CI)RX")
                Start-Service -Name $service
                throw
            }
            Write-Output "Canopus daemon $Id can now receive hub updates."
            return
        }
        Copy-Item -LiteralPath $compiled -Destination $launcher -Force
        if (!(Get-Service -Name $service -ErrorAction SilentlyContinue)) {
            New-Service -Name $service -BinaryPathName $serviceCommand -DisplayName "Canopus daemon ($Id)" -StartupType Manual | Out-Null
        }
        Invoke-NativeChecked sc.exe @('config', $service, 'obj=', "NT SERVICE\$service")
        Invoke-NativeChecked sc.exe @('sidtype', $service, 'unrestricted')
        Invoke-NativeChecked sc.exe @('failure', $service, 'reset=', '60', 'actions=', 'restart/3000/restart/3000/restart/3000')
        Invoke-NativeChecked sc.exe @('failureflag', $service, '1')
        $sid = (New-Object Security.Principal.NTAccount("NT SERVICE\$service")).Translate([Security.Principal.SecurityIdentifier]).Value
        Invoke-NativeChecked icacls.exe @($registry, '/grant:r', "*${sid}:(OI)(CI)M")
        Invoke-NativeChecked icacls.exe @($root, '/grant:r', "*${sid}:(RX)")
        Invoke-NativeChecked icacls.exe @($binaryDir, '/grant:r', "*${sid}:(OI)(CI)M")
        Invoke-NativeChecked icacls.exe @($launcher, '/grant:r', "*${sid}:(RX)")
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
