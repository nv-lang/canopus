#!/bin/sh
# Assemble the installer files served by the daemon ingress for this release.
set -eu
if [ "$#" -ne 3 ]; then
    echo "Usage: $0 <artifacts-directory> <linux-x86_64-canopus> <windows-x86_64-canopus.exe>" >&2
    exit 2
fi
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
version=$(sed -n 's/^const DIRECT_BUILD = "\([0-9][0-9.]*\)"$/\1/p' "$here/../../src/daemon/direct.nv")
protocol=$(sed -n 's/^const DIRECT_VERSION = \([0-9][0-9]*\)$/\1/p' "$here/../../src/daemon/direct.nv")
supervisor=$(sed -n 's/^const UPDATE_SUPERVISOR = \([0-9][0-9]*\)$/\1/p' "$here/../../src/daemon/update.nv")
if [ -z "$version" ] || [ -z "$protocol" ] || [ -z "$supervisor" ]; then
    echo "Missing daemon release metadata" >&2
    exit 2
fi
mkdir -p -- "$1/updates"
tmp=$(mktemp -d "$1/.package.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
install -m 644 -- "$here/install.sh" "$1/install.sh"
install -m 644 -- "$here/install.ps1" "$1/install.ps1"
for name in service-linux.sh service-windows.cs; do
    install -m 644 -- "$here/$name" "$1/$name"
    digest=$(sha256sum < "$1/$name")
    printf '%s\n' "${digest%% *}" > "$1/$name.sha256"
done
release() {
    platform=$1
    name=$2
    install -m 644 -- "$3" "$tmp/$name"
    digest=$(sha256sum < "$tmp/$name")
    digest=${digest%% *}
    size=$(wc -c < "$tmp/$name" | tr -d ' ')
    [ "$size" -gt 0 ] && [ "$size" -le 134217728 ]
    ln -- "$tmp/$name" "$tmp/$digest"
    mv -fT -- "$tmp/$digest" "$out/updates/$digest"
    mv -fT -- "$tmp/$name" "$out/$name"
    printf '%s\n' "$digest" > "$out/$name.sha256"
    printf '{"platform":"%s","arch":"x86_64","version":"%s","protocol":%s,"supervisor":%s,"size":%s,"sha256":"%s"}\n' \
        "$platform" "$version" "$protocol" "$supervisor" "$size" "$digest" > "$tmp/update-$platform.json"
    mv -fT -- "$tmp/update-$platform.json" "$out/update-$platform.json"
}
out=$1
release linux canopus-linux-x86_64 "$2"
release windows canopus-windows-x86_64.exe "$3"

# Remove PTY payloads when refreshing an existing artifact directory.
for asset in pty.mjs package.json package-lock.json; do
    rm -f -- "$1/terminal-auth-$asset" "$1/terminal-auth-$asset.sha256"
done
