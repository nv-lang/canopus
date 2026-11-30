#!/bin/sh
# Assemble the installer files served by the daemon ingress for this release.
set -eu
if [ "$#" -ne 3 ]; then
    echo "Usage: $0 <artifacts-directory> <linux-x86_64-canopus> <windows-x86_64-canopus.exe>" >&2
    exit 2
fi
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
mkdir -p -- "$1"
install -m 644 -- "$here/install.sh" "$1/install.sh"
install -m 644 -- "$here/install.ps1" "$1/install.ps1"
install -m 644 -- "$2" "$1/canopus-linux-x86_64"
install -m 644 -- "$3" "$1/canopus-windows-x86_64.exe"
for name in canopus-linux-x86_64 canopus-windows-x86_64.exe; do
    digest=$(sha256sum < "$1/$name")
    printf '%s\n' "${digest%% *}" > "$1/$name.sha256"
done

for asset in pty.mjs package.json package-lock.json; do
    name="terminal-auth-$asset"
    install -m 644 -- "$here/../terminal-auth/$asset" "$1/$name"
    digest=$(sha256sum < "$1/$name")
    printf '%s\n' "${digest%% *}" > "$1/$name.sha256"
done
