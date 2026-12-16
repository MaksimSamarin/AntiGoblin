#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
source_file="$repo_root/ui/xkeen-manager/backend/routing.cgi"
tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT

extract_function() {
  awk -v name="$2" '$0 == name "() {" { emit=1 } emit { print } emit && $0 == "}" { exit }' "$1"
}
extract_function "$source_file" auth_header_value > "$tmpdir/functions.sh"
extract_function "$source_file" auth_param_value >> "$tmpdir/functions.sh"
extract_function "$source_file" auth_set_cookie_pair >> "$tmpdir/functions.sh"
# Router scripts use Entware gawk at this path; use host awk in the unit test.
sed -i 's#/opt/bin/awk#awk#g' "$tmpdir/functions.sh"
# shellcheck source=/dev/null
. "$tmpdir/functions.sh"

standard='  HTTP/1.1 401 Unauthorized
  X-NDM-Realm: Keenetic Peak
  X-NDM-Challenge: abcdef0123456789
  Set-Cookie: language=ru; Path=/
  Set-Cookie: ndm_session=SID-123_abc; Path=/; SameSite=Strict
  WWW-Authenticate: x-ndw2-interactive realm="Keenetic Peak" challenge="abcdef0123456789" session_cookie="ndm_session"'
test "$(auth_header_value X-NDM-Realm "$standard")" = 'Keenetic Peak'
test "$(auth_header_value x-ndm-challenge "$standard")" = 'abcdef0123456789'
test "$(auth_set_cookie_pair ndm_session "$standard")" = 'ndm_session=SID-123_abc'

fallback='  WWW-Authenticate: x-ndw2-interactive realm=Keenetic-Viva challenge=feedface session_cookie=session_name session_id=session_value'
test "$(auth_param_value realm "$fallback")" = 'Keenetic-Viva'
test "$(auth_param_value challenge "$fallback")" = 'feedface'
test "$(auth_param_value session_cookie "$fallback")" = 'session_name'
test "$(auth_param_value session_id "$fallback")" = 'session_value'

json_body='{"realm":"must-not-be-trusted","challenge":"body-value"}'
test -z "$(auth_header_value X-NDM-Realm "$json_body")"
echo 'PASS: Keenetic auth parses X-NDM/Set-Cookie and legacy WWW-Authenticate formats'

# Issue 27: two WANs (one can be a modem), a guest network and a custom LAN.
# Patch the fixed config path, not the selection logic or the input data.
extract_function "$repo_root/ui/xkeen-manager/backend/xkeen-runtime.sh" xkeen_lan_ip > "$tmpdir/endpoint.sh"
extract_function "$source_file" router_auth_endpoint >> "$tmpdir/endpoint.sh"
extract_function "$repo_root/install.sh" die >> "$tmpdir/endpoint.sh"
extract_function "$repo_root/install.sh" persist_ui_config >> "$tmpdir/endpoint.sh"
sed -i 's#/opt/bin/awk#awk#g; s#/opt/etc/antigoblin.conf#"$auth_conf"#g' "$tmpdir/endpoint.sh"
# shellcheck source=/dev/null
. "$tmpdir/endpoint.sh"

auth_conf="$tmpdir/antigoblin.conf"
ip() {
  case "$*" in
    '-4 route show default') cat "$tmpdir/routes" ;;
    '-4 addr show') cat "$tmpdir/addresses" ;;
    *) return 1 ;;
  esac
}
cat > "$tmpdir/routes" <<'EOF'
default via 192.168.1.1 dev eth0 metric 1
default via 10.5.0.1 dev wwan0 metric 20
EOF
cat > "$tmpdir/addresses" <<'EOF'
1: lo: <LOOPBACK,UP>
    inet 127.0.0.1/8
2: eth0: <UP>
    inet 192.168.1.102/24
3: wwan0: <UP>
    inet 10.5.0.2/24
4: wg0: <UP>
    inet 10.10.0.1/24
EOF
HTTP_HOST="untrusted.example:8899"
SERVER_ADDR=192.168.1.1
test -z "$(router_auth_endpoint)"
cat >> "$tmpdir/addresses" <<'EOF'
5: lan1@eth2: <UP>
    inet 10.0.0.1/24
EOF
test "$(router_auth_endpoint)" = '10.0.0.1'
cat >> "$tmpdir/addresses" <<'EOF'
6: br0: <UP>
    inet 192.168.251.1/24
EOF
unset SERVER_ADDR
test "$(router_auth_endpoint)" = '192.168.251.1'
SERVER_ADDR=10.0.0.1
test "$(router_auth_endpoint)" = '10.0.0.1'
for SERVER_ADDR in 10.5.0.2 192.168.1.102 10.10.0.1 192.168.251.42; do
  test "$(router_auth_endpoint)" = '192.168.251.1'
done
printf 'default\n    nexthop via 10.5.0.1 dev wwan0 weight 1\n    nexthop via 192.168.1.1 dev eth0 weight 1\n' > "$tmpdir/routes"
SERVER_ADDR=10.5.0.2
test "$(router_auth_endpoint)" = '192.168.251.1'

unset ANTIGOBLIN_UI_PORT
UI_PORT=8899
persist_ui_config "$auth_conf"
test "$(cat "$auth_conf")" = 'PORT=8899'
printf '%s\n' 'PORT=9911' '# owner comment' 'ROUTER_AUTH_HOST=192.168.251.1:8080' 'PORT=9912' 'OTHER=$(touch "$tmpdir/executed")' > "$auth_conf"
SERVER_ADDR=10.0.0.1
persist_ui_config "$auth_conf"
test "$UI_PORT" = 9911
test "$(router_auth_endpoint)" = '192.168.251.1:8080'
ANTIGOBLIN_UI_PORT=9998
UI_PORT="$ANTIGOBLIN_UI_PORT"
persist_ui_config "$auth_conf"
persist_ui_config "$auth_conf"
printf '%s\n' 'PORT=9998' '# owner comment' 'ROUTER_AUTH_HOST=192.168.251.1:8080' 'OTHER=$(touch "$tmpdir/executed")' > "$tmpdir/expected"
cmp "$auth_conf" "$tmpdir/expected"
test ! -e "$tmpdir/executed"
if (UI_PORT=65536; persist_ui_config "$auth_conf") 2>/dev/null; then exit 1; fi
cmp "$auth_conf" "$tmpdir/expected"
printf 'ROUTER_AUTH_HOST=192.168.251.1\r\n' > "$auth_conf"
test "$(router_auth_endpoint)" = '192.168.251.1'
printf '%s\n' 'ROUTER_AUTH_HOST=not/an/endpoint' > "$auth_conf"
test "$(router_auth_endpoint)" = '10.0.0.1'
echo 'PASS: auth endpoint stays local on multi-WAN routers and operator config survives upgrades'
