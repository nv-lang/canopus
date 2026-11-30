#!/usr/bin/env bash
set -euo pipefail
umask 077

prepare=false
if [[ ${1:-} == --prepare-updates ]]; then
    prepare=true
    shift
fi
hub=${1:?missing HTTPS hub origin}
id=${2:?missing daemon ID}
token=${CANOPUS_DAEMON_ENROLL_KEY:-}
unset CANOPUS_DAEMON_ENROLL_KEY
hub_pattern='^https://[A-Za-z0-9.:-]+$|^https://\[[0-9A-Fa-f:]+\](:[0-9]+)?$'
[[ $hub =~ $hub_pattern ]] || { echo "Invalid hub origin" >&2; exit 2; }
[[ $id =~ ^[a-z0-9_-]{1,64}$ && ( $prepare == true || $token =~ ^[0-9a-f]{64}$ ) ]] || { echo "Invalid enrollment command" >&2; exit 2; }
[[ $(uname -s) == Linux && $(uname -m) == x86_64 ]] || { echo "The Linux installer requires x86-64" >&2; exit 2; }
[[ $EUID != 0 ]] || { echo "Run under the account that will execute agents" >&2; exit 2; }

root=${XDG_DATA_HOME:-$HOME/.local/share}/canopus-daemon/$id
units=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
unit=canopus-daemon-$id.service
[[ $root == /* && $root != *$'\n'* && $root != *$'\r'* ]] || { echo "Invalid instance path" >&2; exit 2; }
mkdir -p -m 700 -- "$root" "$units"
[[ -O $root && ! -L $root ]] || { echo "The instance directory must belong to this account" >&2; exit 2; }
chmod 700 -- "$root"
exec 9>"$root/install.lock"
flock -n 9 || { echo "Installation is already running" >&2; exit 2; }
if $prepare; then
    [[ -f $root/registered && -f $root/canopus && -f $units/$unit ]] &&
        ! grep -qF service-linux.sh "$units/$unit" ||
        { echo "Expected an installed daemon without a service supervisor" >&2; exit 2; }
else
    [[ ! -f $root/registered ]] || { echo "This daemon instance is already registered" >&2; exit 2; }
fi
if [[ ! -e $root/instance.json ]]; then
    mkdir -m 700 -p -- "$root/worktrees"
    worktree_root=$root/worktrees
    if [[ $worktree_root =~ [[:cntrl:]] ]]; then
        echo "The worktree root cannot contain control characters" >&2
        exit 2
    fi
    worktree_root=${worktree_root//\\/\\\\}
    worktree_root=${worktree_root//\"/\\\"}
    printf '{"worktree_root":"%s"}\n' "$worktree_root" > "$root/instance.json"
fi

systemctl --user show-environment >/dev/null
if [[ $(loginctl show-user "$(id -u)" -p Linger --value) != yes ]]; then
    loginctl enable-linger "$(id -u)"
fi

tmp=$(mktemp -d "$root/.install.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
download() {
    curl --fail --silent --show-error --proto '=https' --connect-timeout 10 --max-time 180 \
        "$hub/daemon/v1/artifacts/$1" -o "$tmp/$1"
}
artifact=canopus-linux-x86_64
download "$artifact"
download "$artifact.sha256"
digest=$(<"$tmp/$artifact.sha256")
[[ $digest =~ ^[0-9a-f]{64}$ ]] || { echo "Invalid daemon artifact checksum" >&2; exit 2; }
printf '%s  %s\n' "$digest" "$tmp/$artifact" | sha256sum --check --status
download service-linux.sh
download service-linux.sh.sha256
supervisor_digest=$(<"$tmp/service-linux.sh.sha256")
[[ $supervisor_digest =~ ^[0-9a-f]{64}$ ]] || { echo "Invalid service supervisor checksum" >&2; exit 2; }
printf '%s  %s\n' "$supervisor_digest" "$tmp/service-linux.sh" | sha256sum --check --status
mkdir -p -m 700 -- "$root/bin"
[[ ! -L $root/bin && -O $root/bin ]] || { echo "Invalid binary directory" >&2; exit 2; }
install -m 700 -- "$tmp/$artifact" "$root/bin/canopus"
if ! $prepare && [[ -n ${CURL_CA_BUNDLE:-} ]]; then
    install -m 600 -- "$CURL_CA_BUNDLE" "$root/hub-ca.pem"
fi
if ! $prepare; then printf '%s\n' "$token" > "$tmp/enroll.key"; fi
unset token

# systemd first unquotes its own syntax, then expands literal %% and $$.
systemd_path() {
    local value=$1
    value=${value//\\/\\\\}
    value=${value//\"/\\\"}
    value=${value//%/%%}
    value=${value//\$/\$\$}
    printf '"%s"' "$value"
}
cat > "$tmp/$unit" <<UNIT
[Unit]
Description=Canopus daemon ($id)
StartLimitIntervalSec=0

[Service]
ExecStart=$(systemd_path "$root/service-linux.sh") $(systemd_path "$root/bin") $(systemd_path "$root")
Restart=on-failure
RestartSec=3s
UMask=0077
KillMode=control-group

[Install]
WantedBy=default.target
UNIT
install -m 700 -- "$tmp/service-linux.sh" "$root/service-linux.sh"
if $prepare; then
    cp -p -- "$units/$unit" "$tmp/unit.previous"
    systemctl --user stop "$unit"
    if install -m 600 -- "$tmp/$unit" "$units/.$unit.new" &&
        mv -fT -- "$units/.$unit.new" "$units/$unit" &&
        systemctl --user daemon-reload && systemctl --user start "$unit" && systemctl --user is-active --quiet "$unit"; then
        printf 'Canopus daemon %s prepared for hub updates. Service: %s\n' "$id" "$unit"
        exit 0
    fi
    install -m 600 -- "$tmp/unit.previous" "$units/$unit"
    rm -f -- "$root/service-linux.sh"
    systemctl --user daemon-reload
    systemctl --user start "$unit"
    echo "Update preparation failed. The previous unit was restored." >&2
    exit 1
fi
install -m 600 -- "$tmp/$unit" "$units/$unit"
systemctl --user daemon-reload
"$root/bin/canopus" daemon enroll --instance "$root" --hub "$hub" --id "$id" --enroll-key-file "$tmp/enroll.key"
rm -f -- "$tmp/enroll.key"
systemctl --user enable --now "$unit"
systemctl --user is-active --quiet "$unit"
printf 'Canopus daemon %s installed. Service: %s\n' "$id" "$unit"
