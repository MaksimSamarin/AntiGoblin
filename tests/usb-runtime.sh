#!/usr/bin/env bash
# Isolate all fixed paths, package operations and network calls.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d "${TMPDIR:-/tmp}/usb-test.XXXXXX")"
trap 'rm -rf "$work"' EXIT
cd "$work"
mkdir -p opt/{bin,etc/init.d,var/opkg-cache,sbin}
sed -n '/^default_route_field() {$/,/^}$/p' "$root/ui/xkeen-manager/backend/routing.cgi" |
  sed 's|/opt/bin/awk|awk|' > fields.sh
. ./fields.sh
test "$(echo 'default via 10.2.0.1 dev eth0 metric 1' | default_route_field dev)" = eth0
test "$(echo 'default via 10.2.0.1 dev eth0' | default_route_field via)" = 10.2.0.1
test "$(echo 'default dev wwan0 scope link metric 1000' | default_route_field dev)" = wwan0
test -z "$(printf 'default dev usb0 scope link\ndefault via 10.0.0.1 dev wan1\n' | default_route_field via)"
test "$(printf 'default proto static\n nexthop via 10.0.0.1 dev ppp0 weight 1\n' | default_route_field dev)" = ppp0

# A failed checksum must stop the worker before the first package.
sed "s|/opt|$work/opt|g" "$root/scripts/xkeen/antigoblin-usb-runtime.sh" > runtime.sh
cat > opt/bin/busybox <<'SH'
#!/bin/sh
exec "$@"
SH
cat > opt/bin/opkg <<'SH'
#!/bin/sh
case "$1" in
  install) echo "${2##*/}" >> "$CALLS"; test "${2##*/}" != "${FAIL_PKG:-}" ;;
  flag) test "$2 $3" = "hold busybox" ;;
  *) exit 7 ;;
esac
SH
for name in opt/etc/init.d/rc.unslung opt/sbin/ldconfig opt/sbin/xray opt/bin/curl opt/bin/jq; do
  printf '#!/bin/sh\nexit 0\n' > "$name"
  chmod +x "$name"
done
chmod +x opt/bin/busybox opt/bin/opkg
export CALLS="$work/calls"
(
  cd opt/var/opkg-cache
  for file in base_1.ipk xray-core_1.ipk xray_1.ipk; do
    printf '%s' "$file" > "$file"
    printf '%s  %s\n' "$(sha256sum "$file" | cut -d' ' -f1)" "$file" >> SHA256SUMS
  done
  echo bad > xray_1.ipk
)
if sh runtime.sh > log 2>&1; then exit 1; fi
test ! -e "$CALLS"
test -d "$work/opt/var/run"
printf xray_1.ipk > opt/var/opkg-cache/xray_1.ipk
if FAIL_PKG=xray-core_1.ipk sh runtime.sh > log 2>&1; then exit 1; fi
test -e "$CALLS" || { cat log; exit 1; }
test "$(wc -l < "$CALLS")" -eq 2
: > "$CALLS"
sh runtime.sh > log 2>&1
printf 'base_1.ipk\nxray-core_1.ipk\nxray_1.ipk\n' | diff - "$CALLS"
grep -q 'USB runtime ready' log
echo 'PASS: Ethernet, LTE, multipath, checksum, ordered install and failed dependency'
