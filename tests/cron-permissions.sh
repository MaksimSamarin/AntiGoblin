#!/bin/sh
set -eu

REPO="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
TEST_DIR="$(mktemp -d)"
trap 'rm -rf "$TEST_DIR"' EXIT INT TERM

# Source only the permission helper; running the installer would alter services.
awk '/^prepare_cron_permissions\(\) \{/ { emit=1 } emit { print } emit && /^\}/ { exit }' \
  "$REPO/install.sh" > "$TEST_DIR/helper.sh"
[ -s "$TEST_DIR/helper.sh" ]
. "$TEST_DIR/helper.sh"

TABLE="$TEST_DIR/cron table"
printf '%s\n' '*/1 * * * * root /opt/bin/run-parts /opt/etc/cron.1min' > "$TABLE"
cp "$TABLE" "$TEST_DIR/expected"
chmod 775 "$TABLE"
prepare_cron_permissions "$TABLE"
[ "$(ls -l "$TABLE" | awk '{print $1}')" = '-rw-------' ]
cmp "$TABLE" "$TEST_DIR/expected"

# Repeated installation preserves both permissions and every existing job.
prepare_cron_permissions "$TABLE"
[ "$(ls -l "$TABLE" | awk '{print $1}')" = '-rw-------' ]
cmp "$TABLE" "$TEST_DIR/expected"
prepare_cron_permissions "$TEST_DIR/absent"
[ ! -e "$TEST_DIR/absent" ]

# A filesystem that cannot change permissions must report failure to the caller.
if (chmod() { return 1; }; prepare_cron_permissions "$TABLE"); then
  echo 'FAIL: chmod failure was hidden' >&2
  exit 1
fi
chmod 775 "$TABLE"
if (chmod() { return 0; }; prepare_cron_permissions "$TABLE"); then
  echo 'FAIL: ineffective chmod was reported as success' >&2
  exit 1
fi
echo 'PASS: cron mode repaired, jobs preserved, repeated/missing-table cases and chmod failures handled'

# Both Entware boot and the USB hook must repair the mounted table before
# reloading an already-running cron. Redirect /opt to a disposable tree.
opt="$TEST_DIR/opt"
mkdir -p "$opt/bin" "$opt/sbin" "$opt/etc/init.d" "$opt/share/xkeen-manager/api"
boot_table="$opt/etc/crontab"
cp "$TEST_DIR/expected" "$boot_table"
cp "$TEST_DIR/expected" "$opt/etc/expected-crontab"
export TEST_SYSTEM_PATH="$PATH"
fixture_script() {
  # Keep the host utilities available even if it is itself an Entware box.
  sed "s|/opt|$opt|g; /^PATH=/s|$|:\$TEST_SYSTEM_PATH|" "$1" > "$2"
}
fixture_script "$REPO/scripts/xkeen/antigoblin-selfheal.initd.sh" "$opt/etc/init.d/S25antigoblin-selfheal"
fixture_script "$REPO/scripts/xkeen/antigoblin-remount-hook.sh" "$TEST_DIR/remount.sh"

cat > "$opt/etc/init.d/S10cron" <<'EOF'
#!/bin/sh
set -eu
etc="$(dirname "$0")/.."
[ "$1" = restart ]
[ "$(ls -ld "$etc/crontab" | awk '{print $1}')" = '-rw-------' ]
cmp "$etc/crontab" "$etc/expected-crontab"
echo restart >> "$etc/cron-actions"
EOF
cat > "$opt/sbin/start-stop-daemon" <<'EOF'
#!/bin/sh
set -eu
[ "$1" != -K ] || exit 0
while [ "$1" != -p ]; do shift; done
printf '%s\n' "$WATCHDOG_TEST_PID" > "$2"
EOF
printf '%s\n' '#!/bin/sh' 'echo "808 root cron -s"' > "$opt/bin/ps"
printf '%s\n' '#!/bin/sh' 'exit 0' > "$opt/bin/logger"
printf '%s\n' '#!/bin/sh' 'exit 0' > "$opt/share/xkeen-manager/api/xkeen-selfheal-loop.sh"
chmod 755 "$opt/etc/init.d/"* "$opt/sbin/start-stop-daemon" "$opt/bin/"* "$opt/share/xkeen-manager/api/xkeen-selfheal-loop.sh"
export WATCHDOG_TEST_PID=$$

chmod 775 "$boot_table"
"$opt/etc/init.d/S25antigoblin-selfheal" start
[ -f "$opt/etc/cron-actions" ] || {
  echo 'FAIL: Entware startup did not reload cron for the mounted crontab' >&2
  exit 1
}
[ "$(cat "$opt/etc/cron-actions")" = restart ]

# An already-private table must not cause another restart.
"$opt/etc/init.d/S25antigoblin-selfheal" start
[ "$(cat "$opt/etc/cron-actions")" = restart ]

# Model a filesystem that restores the loose permissions on USB remount.
chmod 775 "$boot_table"
sh "$TEST_DIR/remount.sh"
[ "$(wc -l < "$opt/etc/cron-actions" | tr -d ' ')" = 2 ]

# A chmod that reports success without changing mode must not reload cron
# or break watchdog startup.
chmod 775 "$boot_table"
printf '%s\n' '#!/bin/sh' 'exit 0' > "$opt/bin/chmod"
chmod 755 "$opt/bin/chmod"
"$opt/etc/init.d/S25antigoblin-selfheal" start
[ "$(wc -l < "$opt/etc/cron-actions" | tr -d ' ')" = 2 ]
cmp "$boot_table" "$TEST_DIR/expected"
echo 'PASS: boot and USB remount restore cron before reload, preserve jobs, and skip redundant or unsafe reloads'
