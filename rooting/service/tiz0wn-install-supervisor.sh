#!/bin/sh
# Run this by content from an already-established Tiz0wn root shell.
# Arguments: Vetro request directory, expected service UID, expected SMACK label.
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
umask 077

BASE=${1:-}
EXPECTED_UID=${2:-}
EXPECTED_SMACK=${3:-}
ROOT=/opt/usr/share/tvroot
DEST="$ROOT/vetro-bridge"
BOOT="$ROOT/boot"
BACKUP="$ROOT/boot.vetro-backup"

fail() { printf 'Vetro/Tiz0wn setup failed: %s\n' "$*" >&2; exit 1; }
[ "$(id -u 2>/dev/null)" = "0" ] || fail "run from the existing root context"
[ "$(id -g 2>/dev/null)" = "0" ] || fail "root group is required"
case "$(/bin/cat /proc/self/attr/current 2>/dev/null || true)" in
    System|System::Privileged) : ;;
    *) fail "unexpected root security context" ;;
esac
case "$BASE" in /home/owner/share/tmp/sdk_tools/archive-root-????????????????/manual-root) : ;; *) fail "invalid Vetro request path" ;; esac
case "$EXPECTED_UID" in ''|*[!0-9]*) fail "invalid service UID" ;; esac
case "$EXPECTED_SMACK" in User::Pkg::* ) : ;; *) fail "invalid Vetro SMACK label" ;; esac
case "$EXPECTED_SMACK" in *[!A-Za-z0-9_.:-]*) fail "SMACK label contains unsupported characters" ;; esac

[ -d "$BASE" ] && [ ! -L "$BASE" ] || fail "request directory missing or symlinked"
PACKAGE_DIR=${BASE%/manual-root}
STAGE=${PACKAGE_DIR%/*}
[ -d "$PACKAGE_DIR" ] && [ ! -L "$PACKAGE_DIR" ] || fail "package staging directory missing or symlinked"
[ -d "$STAGE" ] && [ ! -L "$STAGE" ] || fail "Vetro staging root missing or symlinked"
[ "$(stat -c '%u' "$BASE" 2>/dev/null || echo unknown)" = "$EXPECTED_UID" ] || fail "request directory owner mismatch"
[ "$(stat -c '%u' "$PACKAGE_DIR" 2>/dev/null || echo unknown)" = "$EXPECTED_UID" ] || fail "package directory owner mismatch"
[ "$(stat -c '%u' "$STAGE" 2>/dev/null || echo unknown)" = "$EXPECTED_UID" ] || fail "staging root owner mismatch"
for name in boot-supervisor.sh root-agent.js worker.sh start.sh agent.port service.pid service.uid service.smack; do
    file="$BASE/$name"
    [ -f "$file" ] && [ ! -L "$file" ] || fail "missing or unsafe request file: $name"
    [ "$(stat -c '%u' "$file" 2>/dev/null || echo unknown)" = "$EXPECTED_UID" ] || fail "wrong owner: $name"
done
[ "$(cat "$BASE/service.uid")" = "$EXPECTED_UID" ] || fail "service UID does not match"
[ "$(cat "$BASE/service.smack")" = "$EXPECTED_SMACK" ] || fail "service SMACK label does not match"

pid=$(cat "$BASE/service.pid")
case "$pid" in ''|*[!0-9]*) fail "invalid service PID" ;; esac
kill -0 "$pid" 2>/dev/null || fail "Vetro service is not running"
[ "$(awk '$1=="Uid:" {print $2; exit}' "/proc/$pid/status" 2>/dev/null)" = "$EXPECTED_UID" ] || fail "live service UID mismatch"
[ "$(/bin/cat "/proc/$pid/attr/current" 2>/dev/null || true)" = "$EXPECTED_SMACK" ] || fail "live service SMACK label mismatch"

[ -d "$ROOT" ] && [ ! -L "$ROOT" ] || fail "Tiz0wn root directory missing or symlinked"
[ "$(stat -c '%u' "$ROOT" 2>/dev/null || echo unknown)" = "0" ] || fail "Tiz0wn root directory is not root-owned"
[ -f "$BOOT" ] && [ ! -L "$BOOT" ] || fail "Tiz0wn boot script missing or symlinked"
[ ! -L "$BACKUP" ] || fail "Tiz0wn boot backup path is a symlink"
if [ -e "$BACKUP" ]; then
    [ -f "$BACKUP" ] && [ "$(stat -c '%u' "$BACKUP" 2>/dev/null || echo unknown)" = "0" ] || fail "existing boot backup is not a root-owned regular file"
fi
[ "$(stat -c '%u' "$BOOT" 2>/dev/null || echo unknown)" = "0" ] || fail "Tiz0wn boot script is not root-owned"
[ ! -L "$DEST" ] || fail "Vetro supervisor destination is a symlink"
if [ -e "$DEST" ]; then
    [ -d "$DEST" ] && [ "$(stat -c '%u' "$DEST" 2>/dev/null || echo unknown)" = "0" ] || fail "Vetro supervisor destination is not a root-owned directory"
fi

mkdir -p "$DEST"
chmod 700 "$DEST"
cp "$BASE/boot-supervisor.sh" "$DEST/supervisor.sh.tmp"
chown 0:0 "$DEST/supervisor.sh.tmp"
chmod 700 "$DEST/supervisor.sh.tmp"
mv -f "$DEST/supervisor.sh.tmp" "$DEST/supervisor.sh"

printf 'VETRO_UID=%s\nVETRO_SMACK=\047%s\047\n' "$EXPECTED_UID" "$EXPECTED_SMACK" >"$DEST/config.tmp"
chown 0:0 "$DEST/config.tmp"
chmod 600 "$DEST/config.tmp"
mv -f "$DEST/config.tmp" "$DEST/config"

if [ ! -f "$BACKUP" ]; then
    cp -p "$BOOT" "$BACKUP"
    chown 0:0 "$BACKUP"
fi

if ! grep -Fq '# VETRO_TIZ0WN_BRIDGE_BEGIN' "$BOOT"; then
    cat >>"$BOOT" <<'VETRO_TIZ0WN_BOOT'
# VETRO_TIZ0WN_BRIDGE_BEGIN
if [ -r /opt/usr/share/tvroot/vetro-bridge/supervisor.sh ]; then
    /usr/bin/setsid /bin/sh -c "$(/bin/cat /opt/usr/share/tvroot/vetro-bridge/supervisor.sh)" \
        vetro-tiz0wn-supervisor /opt/usr/share/tvroot/vetro-bridge \
        </dev/null >/opt/usr/share/tvroot/vetro-bridge/supervisor.log 2>&1 &
fi
# VETRO_TIZ0WN_BRIDGE_END
VETRO_TIZ0WN_BOOT
fi

printf 'Installed Tiz0wn supervisor and boot hook. Backup: %s\n' "$BACKUP"
printf 'Starting the supervisor in this boot...\n'
/usr/bin/setsid /bin/sh -c "$(/bin/cat "$DEST/supervisor.sh")" \
    vetro-tiz0wn-supervisor "$DEST" </dev/null >"$DEST/supervisor.log" 2>&1 &
