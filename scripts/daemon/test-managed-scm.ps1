# Elevated fixture setup and teardown for managed_test.py --scm in a disposable VM.
param(
    [Parameter(Mandatory=$true)][ValidateSet('install','stop','remove')][string]$Action,
    [Parameter(Mandatory=$true)][ValidatePattern('^qa359-[0-9a-f]{8}-scm$')][string]$Id,
    [string]$Binary,
    [string]$Fixture
)
$ErrorActionPreference = 'Stop'
$name = "CanopusDaemon_$Id"
$parent = Join-Path $env:ProgramData 'CanopusDaemon'
$root = Join-Path $parent $Id
$registry = Join-Path $parent 'daemon-instances'

function Remove-Fixture {
    if (Get-Service -Name $name -ErrorAction SilentlyContinue) {
        Stop-Service -Name $name
        & sc.exe delete $name | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Could not delete fixture service $name." }
    }
    Remove-Item -LiteralPath (Join-Path $registry "$Id.json"),(Join-Path $registry "$Id.lock") -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}

switch ($Action) {
    'install' {
        if ((Test-Path -LiteralPath $root) -or (Get-Service -Name $name -ErrorAction SilentlyContinue)) {
            throw "Fixture $Id already exists."
        }
        $bin = Join-Path $root 'bin'
        $data = Join-Path $root 'data'
        $launcher = Join-Path $root 'service.exe'
        New-Item -ItemType Directory -Path $bin,$data -Force | Out-Null
        New-Item -ItemType Directory -Path $registry -Force | Out-Null
        try {
            & icacls.exe $root /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
            if ($LASTEXITCODE -ne 0) { throw 'Could not protect the fixture service files.' }
            Copy-Item -LiteralPath $Binary -Destination (Join-Path $bin 'canopus-windows-x86_64.exe')
            foreach ($file in @('identity.json','instance.json','hub-ca.pem')) {
                Copy-Item -LiteralPath (Join-Path $Fixture $file) -Destination $data
            }
            $source = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'service-windows.cs') -Raw
            Add-Type -TypeDefinition $source -ReferencedAssemblies @('System.dll','System.Core.dll','System.ServiceProcess.dll') -OutputAssembly $launcher -OutputType ConsoleApplication
            New-Service -Name $name -BinaryPathName ('"' + $launcher + '" ' + $name) -StartupType Manual | Out-Null
            Start-Service -Name $name
        } catch {
            Remove-Fixture
            throw
        }
    }
    'stop' { Stop-Service -Name $name }
    'remove' { Remove-Fixture }
}
