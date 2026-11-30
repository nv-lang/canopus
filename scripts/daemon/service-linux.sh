#!/usr/bin/env bash
# ExecStart for the per-instance systemd user service.
set -euo pipefail
umask 077
bin=${1:?missing binary directory}
data=${2:?missing data directory}
cd -- "$bin"
export CANOPUS_DAEMON_UPDATE_BIN=$bin CANOPUS_DAEMON_UPDATE_PLATFORM=linux
unset CANOPUS_DAEMON_UPDATE_TRIAL
child=

atomic_text() {
    local name=$1
    shift
    printf '%s\n' "$@" > "$name.new"
    mv -fT -- "$name.new" "$name"
}

copy_binary() {
    install -m 700 -- "$1" "$2.new"
    mv -fT -- "$2.new" "$2"
}

finish() {
    atomic_text update-result "$1" "$2" "$3"
    rm -f -- update-request update-ready update-candidate update-trial
}

read_operation() {
    IFS= read -r operation < "$1"
    [[ $operation =~ ^[0-9a-f]{48}$ ]]
}

recover_trial() {
    read_operation update-trial
    if [[ -f update-result ]] && grep -qxF "$operation" update-result &&
        grep -qxF succeeded update-result; then
        rm -f -- update-request update-ready update-trial
    else
        copy_binary canopus.previous canopus
        finish "$operation" rolled_back "$1"
    fi
}

stop_child() {
    if [[ -n $child ]]; then
        kill -TERM "$child" 2>/dev/null || true
    fi
}
trap 'stop_child; exit 0' TERM INT

if [[ -f update-trial ]]; then
    recover_trial 'service stopped before the new version confirmed readiness'
elif [[ -f update-request ]]; then
    read_operation update-request
    digest=$(sed -n '2p' update-request)
    if [[ $digest =~ ^[0-9a-f]{64}$ ]] &&
        printf '%s  update-candidate\n' "$digest" | sha256sum --check --status; then
        copy_binary canopus canopus.previous
        atomic_text update-trial "$operation"
        rm -f -- update-ready
        mv -fT -- update-candidate canopus
        export CANOPUS_DAEMON_UPDATE_TRIAL=$operation
    else
        finish "$operation" failed 'staged binary failed SHA-256 verification at restart'
    fi
fi

./canopus daemon start --instance "$data" &
child=$!
if [[ -n ${CANOPUS_DAEMON_UPDATE_TRIAL:-} ]]; then
    deadline=$((SECONDS + 45))
    while kill -0 "$child" 2>/dev/null && (( SECONDS < deadline )); do
        if [[ -f update-ready ]] && grep -qxF "$operation" update-ready; then
            finish "$operation" succeeded 'new version confirmed readiness'
            break
        fi
        sleep 0.2
    done
    if [[ -f update-trial ]]; then
        reason='new version exited before confirming readiness'
        if kill -0 "$child" 2>/dev/null; then
            reason='new version timed out before confirming readiness'
            kill -KILL "$child" 2>/dev/null || true
        fi
        wait "$child" 2>/dev/null || true
        recover_trial "$reason"
        exit 75
    fi
fi
code=0
wait "$child" || code=$?
if [[ -f update-request ]]; then exit 75; fi
exit "$code"
