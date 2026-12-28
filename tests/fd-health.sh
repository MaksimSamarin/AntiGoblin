#!/bin/sh
# Regression: a busy router is not FD-critical at 1335/4095. Exercise the
# actual selfheal collector and streak counter against a disposable /proc.
set -eu
repo="$(cd "$(dirname "$0")/.." && pwd)"
fix="$(mktemp -d)"
trap 'rm -rf "$fix"' EXIT
extract() { awk -v name="$2" '$0 == name "() {" { emit=1 } emit { print } emit && $0 == "}" { exit }' "$1"; }
sed -n '/^XKEEN_FD_WARN_PERCENT=/,/^}$/p' "$repo/ui/xkeen-manager/backend/xkeen-runtime.sh" > "$fix/functions"
for name in capture_health_metrics update_fd_critical_streak; do
  extract "$repo/ui/xkeen-manager/backend/xkeen-selfheal.sh" "$name" |
    sed "s@/proc/@$fix/proc/@g;s@/opt/bin/awk@awk@g" >> "$fix/functions"
done
mkdir -p "$fix/proc/999/fd" "$fix/proc/sys/net/netfilter"
printf 'MemAvailable: 250000 kB\nMemTotal: 500000 kB\n' > "$fix/proc/meminfo"
printf '0\n' > "$fix/proc/sys/net/netfilter/nf_conntrack_count"
printf '32768\n' > "$fix/proc/sys/net/netfilter/nf_conntrack_max"
. "$fix/functions"
get_xray_pid() { echo 999; }
get_xray_remote_endpoint() { :; }
capture_xray_remote_socket_metrics() { :; }
xray_ready() { return 0; }
ls() { if [ "$1" = "$fix/proc/999/fd" ]; then seq 1 "$test_fd"; else command ls "$@"; fi; }
XRAY_REMOTE_FIN_WAIT_WARN_THRESHOLD=20
XRAY_REMOTE_FIN_WAIT_CRITICAL_THRESHOLD=50
XRAY_REMOTE_ORPHAN_FIN_CRITICAL_THRESHOLD=30
XRAY_FD_CRITICAL_STREAK_FILE="$fix/streak"
check() {
  test_fd=$1
  printf 'Max open files %s %s files\n' "$2" "$2" > "$fix/proc/999/limits"
  capture_health_metrics
  [ "$XRAY_FD_COUNT" = "$test_fd" ]
  [ "$HEALTH_STATUS" = "$3" ] || { echo "FAIL: $1/$2: $HEALTH_STATUS, expected $3"; exit 1; }
  update_fd_critical_streak
}
for i in 1 2 3 4; do check 1335 4095 ok; done
[ "$XRAY_FD_CRITICAL_STREAK" = 0 ]
[ ! -f "$XRAY_FD_CRITICAL_STREAK_FILE" ]
check 3275 4095 ok
check 3276 4095 fd_warn
check 3890 4095 fd_warn
for i in 1 2 3; do check 3891 4095 fd_critical; done
[ "$XRAY_FD_CRITICAL_STREAK" = 3 ]
check 1335 4095 ok
[ "$XRAY_FD_CRITICAL_STREAK" = 0 ]
check 500 512 fd_critical
check 1335 0 ok
check 1335 unlimited ok
# Limit values seen on 64-bit Linux must also work in 32-bit awk/shell.
[ "$(xkeen_fd_severity 500000 1048576)" = ok ]
[ "$(xkeen_fd_severity 800000000 1000000000)" = warn ]
[ "$(xkeen_fd_severity 950000000 1000000000)" = critical ]
[ "$(xkeen_fd_severity '' '')" = ok ]
[ "$(xkeen_fd_severity -1 512)" = ok ]
echo 'PASS: selfheal respects process FD limits, boundary pressure and sustained critical streak; healthy load never arms FD recovery'
