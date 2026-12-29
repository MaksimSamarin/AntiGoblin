#!/bin/sh
# Run actual CGI dispatch with a synthetic authenticated session and local stubs.
set -eu
root="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
fix="$(mktemp -d)"
trap 'rm -rf "$fix"' EXIT
export fix
mkdir -p "$fix/opt/etc/xray/configs" "$fix/opt/sbin" "$fix/opt/bin" "$fix/opt/share/xkeen-manager/api" "$fix/opt/etc/sing-box"
live="$fix/opt/etc/xray/configs/04_outbounds.json"
sed "s@/opt/bin/awk@awk@g;s@/opt/bin/jq@jq@g;s@/opt/@$fix/opt/@g;s@/tmp/xkeen-@$fix/xkeen-@g;s@/proc/@$fix/proc/@g" \
  "$root/ui/xkeen-manager/backend/routing.cgi" |
  sed '/^case "\$REQUEST_METHOD" in/i\
require_router_session() { :; }' > "$fix/cgi"
cat > "$fix/opt/share/xkeen-manager/api/xkeen-runtime.sh" <<'EOF'
xkeen_lock_acquire() { return 0; }
xkeen_lock_release() { :; }
xkeen_resolve_ipv4() { echo 192.0.2.1; }
xkeen_masque_supported() { [ ! -f "$fix/old" ]; }
pidof() { echo 23; }
ipset() { return 1; }
netstat() {
  echo 'tcp 0 0 0.0.0.0:61219 0.0.0.0:* LISTEN 22/xray'
  echo 'udp 0 0 127.0.0.1:62640 0.0.0.0:* 22/xray'
  echo 'udp 0 0 0.0.0.0:61221 0.0.0.0:* 23/sing-box'
  echo 'udp 0 0 127.0.0.1:1234 192.0.2.1:443 22/xray'
  echo 'udp 0 0 127.0.0.1:1235 192.0.2.1:443 23/sing-box'
  echo 'tcp 0 0 127.0.0.1:1236 192.0.2.1:443 ESTABLISHED 22/xray'
}
EOF
sed -n '/^XKEEN_FD_WARN_PERCENT=/,/^}$/p' "$root/ui/xkeen-manager/backend/xkeen-runtime.sh" >> "$fix/opt/share/xkeen-manager/api/xkeen-runtime.sh"
cat > "$fix/opt/sbin/xray" <<'EOF'
#!/bin/sh
[ "$2" = -test ] && [ ! -f "$fix/old" ]
EOF
cat > "$fix/opt/bin/curl" <<'EOF'
#!/bin/sh
case "$*" in *'--socks5-hostname 127.0.0.1:61080'*) touch "$fix/verified" ;; *) exit 2 ;; esac
EOF
chmod +x "$fix/opt/sbin/xray" "$fix/opt/bin/curl"
request() {
  REQUEST_METHOD="$1" QUERY_STRING="kind=$2" sh "$fix/cgi" > "$fix/result"
  if grep -q 'sensitive-marker' "$fix/result"; then exit 1; fi
  tr -d '\r' < "$fix/result" | sed '1,/^$/d' | jq -e "$3" >/dev/null
}
echo '{"outbounds":[{"tag":"vless-reality","protocol":"vless","settings":{"vnext":[{"address":"vpn.test","port":443}]},"streamSettings":{"network":"xhttp","tlsSettings":{"alpn":["h3"]},"xhttpSettings":{"extra":{"downloadSettings":{"address":"down.test","port":8443,"tlsSettings":{"alpn":["h2"]}}}}}}]}' > "$live"
echo '{"outbounds":[{"tag":"vless-reality","protocol":"masque","settings":{"address":"mq.test","port":443},"streamSettings":{"network":"masque","tlsSettings":{"alpn":["h2"]},"masqueSettings":{"headers":{"Authorization":"sensitive-marker"}}}}]}' > "$fix/mq"
# Only the soft limit should affect FD pressure.
mkdir -p "$fix/proc/22/fd"
for i in 1 2 3 4 5 6 7 8; do touch "$fix/proc/22/fd/$i"; done
echo 'Max open files 4095 8192 files' > "$fix/proc/22/limits"
request GET stack-info '.runtime | .fdWarnPercent==80 and .fdCriticalPercent==95 and .fdWarn==3276 and .fdCritical==3891'
echo 'Max open files 10 8192 files' > "$fix/proc/22/limits"
request GET health '.healthStatus=="fd_warn" and .xrayFd=={count:8,limit:10,severity:"warn"}'
echo 'Max open files 8 8192 files' > "$fix/proc/22/limits"
request GET health '.healthStatus=="fd_critical" and .xrayFd.severity=="critical"'
echo 'Max open files unlimited unlimited files' > "$fix/proc/22/limits"
request GET health '.healthStatus=="ok" and .xrayFd.severity=="ok" and .xrayFd.limit==0'
touch "$fix/old"
request GET health '.services.xray.masque==false and .vpnTunnel.transport=="udp" and .vpnTunnel.total==1 and .vpnTunnel.download=="↓ down.test:8443 h2"'
request POST outbounds '.ok==false' < "$fix/mq"
grep -q down.test "$live"
rm "$fix/old"
request POST outbounds '.ok==true' < "$fix/mq"
request GET health '.services.xray.masque and .vpnTunnel.host=="mq.test" and .vpnTunnel.transport=="tcp" and .vpnTunnel.total==1 and .vpnTunnel.established==1'
echo '{"tunnel":{"protocol":"masque"}}' | request POST probe '.ok==false'
test ! -f "$fix/verified"
jq '{tunnel:.outbounds[0]}' "$live" | request POST probe '.ok and .tunnel'
test -f "$fix/verified"
echo '{"outbounds":[{"tag":"vless-reality","protocol":"socks"}]}' > "$live"
echo '{"outbounds":[{"tag":"proxy","type":"hysteria2","server":"hy.test","server_port":443}]}' > "$fix/opt/etc/sing-box/xkeen.json"
request GET health '.vpnTunnel.host=="hy.test" and .vpnTunnel.transport=="udp" and .vpnTunnel.total==1'
echo 'PASS CGI health, applied tunnel, old core rejection, authenticated SOCKS probe and Hy2'

# Probe the actual runtime helper against the simulated old and new parsers.
sed -n '/^xkeen_hysteria_supported() {$/,/^}$/p' "$root/ui/xkeen-manager/backend/xkeen-runtime.sh" >> "$fix/opt/share/xkeen-manager/api/xkeen-runtime.sh"
touch "$fix/old"
request GET hy2-support '.ok and .supported==false'
rm "$fix/old"
request GET hy2-support '.ok and .supported'
echo '{"outbounds":[{"tag":"vless-reality","protocol":"hysteria","settings":{"version":2,"address":"native.test","port":443}}]}' > "$live"
request GET health '.vpnTunnel.protocol=="hysteria" and .vpnTunnel.host=="native.test" and .vpnTunnel.transport=="udp" and .vpnTunnel.total==1'
echo 'PASS native Hy2 capability and Xray UDP health'
