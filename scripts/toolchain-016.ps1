# Runs a Nova toolchain (Oracle 0.1.6 or newer) with the environment of its own kit.
# Changes nothing outside the process: PATH and the Nova variables live for this run only.
#   powershell -File scripts/toolchain-016.ps1 -NovaHome C:/work/nova-oracle-0.1.6-windows-x86_64 -Rest "check src/server/hub.nv --color never"
param(
    [Parameter(Mandatory = $true)][string]$NovaHome,
    [string]$Rest = "check src/server/hub.nv --color never"
)
$ErrorActionPreference = 'SilentlyContinue'
. (Join-Path $NovaHome "setup-env.ps1") | Out-Null
& (Join-Path $NovaHome "nova.exe") $Rest.Split(' ') 2>&1
exit $LASTEXITCODE
