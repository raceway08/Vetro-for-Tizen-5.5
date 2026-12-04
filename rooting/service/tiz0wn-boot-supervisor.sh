#!/bin/sh
# Tiz0wn-side bridge for Vetro's authenticated root-agent protocol.
# Install this into the existing Tiz0wn /opt boot hook; it does not modify
# firmware partitions, UEP, SMACK policy, or device account databases.
set -u

ROOT_DIR=${1:-/opt/usr/share/tvroot/vetro-bridge}
CONFIG="$ROOT_DIR/config"
STAGE=/home/owner/share/tmp/sdk_tools
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
umask 077

log() {
    printf '%s %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || echo unknown)" "$*" \
        >>"$ROOT_DIR/supervisor.log" 2>/dev/null || true
}

[ "$(id -u 2>/dev/null)" = "0" ] || exit 70
[ -d "$ROOT_DIR" ] && [ ! -L "$ROOT_DIR" ] || exit 71
ROOT_OWNER=$(stat -c '%u' "$ROOT_DIR" 2>/dev/null || echo unknown)
ROOT_MODE=$(stat -c '%a' "$ROOT_DIR" 2>/dev/null || echo unknown)
[ "$ROOT_OWNER" = "0" ] && [ "$ROOT_MODE" = "700" ] || exit 72
[ -f "$CONFIG" ] && [ ! -L "$CONFIG" ] || exit 73
CONFIG_OWNER=$(stat -c '%u' "$CONFIG" 2>/dev/null || echo unknown)
CONFIG_MODE=$(stat -c '%a' "$CONFIG" 2>/dev/null || echo unknown)
[ "$CONFIG_OWNER" = "0" ] && [ "$CONFIG_MODE" = "600" ] || exit 74

# The config is created by the root-only installer and is not sourced from
# the Vetro request directory.
. "$CONFIG"
case "$VETRO_UID" in ''|*[!0-9]*) exit 74 ;; esac
case "$VETRO_SMACK" in User::Pkg::* ) : ;; *) exit 75 ;; esac
case "$VETRO_SMACK" in *[!A-Za-z0-9_.:-]*) exit 76 ;; esac
printf '%s\n' "$$" >"$ROOT_DIR/supervisor.pid"

owner_of() {
    stat -c '%u' "$1" 2>/dev/null
}

regular_owned() {
    file=$1
    [ -f "$file" ] && [ ! -L "$file" ] || return 1
    [ "$(owner_of "$file" 2>/dev/null)" = "$VETRO_UID" ]
}

directory_owned() {
    dir=$1
    [ -d "$dir" ] && [ ! -L "$dir" ] || return 1
    [ "$(owner_of "$dir" 2>/dev/null)" = "$VETRO_UID" ]
}

service_is_current() {
    request=$1
    regular_owned "$request/service.pid" || return 1
    regular_owned "$request/service.uid" || return 1
    regular_owned "$request/service.smack" || return 1
    pid=$(cat "$request/service.pid" 2>/dev/null) || return 1
    uid=$(cat "$request/service.uid" 2>/dev/null) || return 1
    smack=$(cat "$request/service.smack" 2>/dev/null) || return 1
    case "$pid" in ''|*[!0-9]*) return 1 ;; esac
    [ "$uid" = "$VETRO_UID" ] || return 1
    [ "$smack" = "$VETRO_SMACK" ] || return 1
    kill -0 "$pid" 2>/dev/null || return 1
    proc_uid=$(awk '$1=="Uid:" {print $2; exit}' "/proc/$pid/status" 2>/dev/null)
    proc_smack=$(cat "/proc/$pid/attr/current" 2>/dev/null)
    [ "$proc_uid" = "$VETRO_UID" ] || return 1
    [ "$proc_smack" = "$VETRO_SMACK" ] || return 1
    return 0
}

agent_is_alive() {
    request=$1
    [ -f "$request/active.pids" ] && [ ! -L "$request/active.pids" ] || return 1
    read -r node_pid node_start worker_pid extra <"$request/active.pids" || return 1
    [ -z "${extra:-}" ] || return 1
    case "$node_pid" in ''|*[!0-9]*) return 1 ;; esac
    case "$node_start" in ''|*[!0-9]*) return 1 ;; esac
    kill -0 "$node_pid" 2>/dev/null || return 1
    node_state=$(awk '$1=="State:" {print $2; exit}' "/proc/$node_pid/status" 2>/dev/null)
    [ "$node_state" != "Z" ] && [ "$node_state" != "X" ] || return 1
    node_stat=$(cat "/proc/$node_pid/stat" 2>/dev/null) || return 1
    node_tail=${node_stat##*) }
    actual_start=$(printf '%s\\n' "$node_tail" | awk '{print $20}')
    [ "$actual_start" = "$node_start" ]
}

log "started for service UID $VETRO_UID / $VETRO_SMACK"
while :; do
    if ! directory_owned "$STAGE"; then sleep 3; continue; fi
    for request in "$STAGE"/archive-root-????????????????/manual-root; do
        [ -d "$request" ] || continue
        case "$request" in "$STAGE"/archive-root-????????????????/manual-root) : ;; *) continue ;; esac
        package_dir=${request%/manual-root}
        directory_owned "$package_dir" || continue
        directory_owned "$request" || continue
        service_is_current "$request" || continue
        regular_owned "$request/root-agent.js" || continue
        regular_owned "$request/worker.sh" || continue
        regular_owned "$request/start.sh" || continue
        regular_owned "$request/agent.port" || continue
        [ -s "$request/root-agent.token" ] && regular_owned "$request/root-agent.token" || continue
        port=$(cat "$request/agent.port" 2>/dev/null) || continue
        case "$port" in ''|*[!0-9]*) continue ;; esac
        [ "$port" -ge 1 ] && [ "$port" -le 65535 ] || continue
        agent_is_alive "$request" && continue

        now=$(date +%s 2>/dev/null || echo 0)
        last=$(cat "$request/last-supervisor-start" 2>/dev/null || echo 0)
        case "$last" in ''|*[!0-9]*) last=0 ;; esac
        [ "$now" -ge "$last" ] || last=0
        [ "$((now - last))" -ge 8 ] || continue

        # mkdir is the atomic single-launch gate when multiple boot retries run.
        mkdir "$request/supervisor.lock" 2>/dev/null || continue
        printf '%s\n' "$now" >"$request/last-supervisor-start"
        start_source=$(/bin/cat "$request/start.sh" 2>/dev/null) || start_source=
        if [ -n "$start_source" ]; then
            /usr/bin/setsid /bin/sh -c "$start_source" vetro-tiz0wn-agent "$request" \
                </dev/null >>"$request/supervisor-output.log" 2>&1 &
            log "dispatched Vetro agent request $package_dir"
        else
            log "request had no readable start source: $package_dir"
        fi
        rmdir "$request/supervisor.lock" 2>/dev/null || true
    done
    sleep 3
done
