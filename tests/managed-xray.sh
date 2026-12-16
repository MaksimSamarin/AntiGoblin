#!/bin/sh
# Disposable Entware tree. Never invoke a real installer, service or network.
set -eu
repo="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
fix="$(mktemp -d)"
trap 'rm -rf "$fix"' EXIT
export fix
mkdir -p "$fix/bin" "$fix/opt/sbin" "$fix/opt/etc/init.d" "$fix/opt/var/run" "$fix/opt/share/xkeen-manager/api"
priv="$fix/opt/libexec/antigoblin/xray"
init="$fix/opt/etc/init.d/S24xray"
pkg="$fix/opt/sbin/xray"
cat > "$pkg" <<'EOF'
#!/bin/sh
test "$XRAY_LOCATION_ASSET" = "$fix/opt/etc/xray/dat" || exit 25
case "$1" in
  version) echo "Xray 26.11.9" ;;
  run) test "$2" = -test && test "$3" = -confdir && test "$4" = "$fix/opt/etc/xray/configs" && test ! -f "$fix/reject" ;;
esac
EOF
sed 's/26.11.9/25.5.16/' "$pkg" > "$fix/old"
cp "$pkg" "$fix/core"
cp "$fix/old" "$pkg"
echo '# managed' >> "$fix/core"
echo archive > "$fix/archive"
cp "$pkg" "$fix/original"
cat > "$fix/opt/share/xkeen-manager/api/xkeen-runtime.sh" <<'EOF'
XRAY_BIN="$fix/opt/sbin/xray"
[ ! -x "$fix/opt/libexec/antigoblin/xray" ] || XRAY_BIN="$fix/opt/libexec/antigoblin/xray"
xkeen_lock_acquire() { mkdir "$fix/runtime"; }
xkeen_lock_release() { rmdir "$fix/runtime"; }
EOF
cat > "$init" <<'EOF'
#!/bin/sh
PROCS=xray
ARGS="run -confdir /opt/etc/xray/configs"
export XRAY_LOCATION_ASSET=/opt/etc/xray/dat
PATH=/opt/sbin:$PATH
. /opt/etc/init.d/rc.func
EOF
cat > "$fix/opt/etc/init.d/rc.func" <<'EOF'
test "$1" = restart || exit 1
found="$(command -v xray)"
echo "${found#"$PWD"/}" > "$fix/current"
echo $(( $(cat "$fix/pid") + 1 )) > "$fix/pid"
EOF
cat > "$fix/bin/netstat" <<'EOF'
#!/bin/sh
p=$(cat "$fix/pid")
echo "tcp 0 0 0:61219 x LISTEN $p/xray"
echo "tcp 0 0 0:61080 x LISTEN $p/xray"
if grep -q libexec "$fix/current" && test -f "$fix/broken"; then exit 0; fi
echo "udp 0 0 0:62640 x $p/xray"
EOF
cat > "$fix/bin/readlink" <<'EOF'
#!/bin/sh
case "$2" in /proc/*/exe) cat "$fix/current";; *) echo "$2";; esac
EOF
cat > "$fix/bin/curl" <<'EOF'
#!/bin/sh
while [ "$1" != -o ]; do shift; done
cp "$fix/archive" "$2"
EOF
printf '#!/bin/sh\ncat "$fix/core"\n' > "$fix/bin/unzip"
printf '#!/bin/sh\ncase "$1" in -s) echo Linux;; *) cat "$fix/arch";; esac\n' > "$fix/bin/uname"
printf '#!/bin/sh\nexit 0\n' > "$fix/bin/sleep"
chmod +x "$fix/bin/"* "$pkg" "$init"
echo 10 > "$fix/pid"
echo "$pkg" > "$fix/current"
zip=$(sha256sum "$fix/archive" | awk '{print $1}')
bin=$(sha256sum "$fix/core" | awk '{print $1}')
sed -e "s@/opt/@$fix/opt/@g" -e "s@/tmp/xkeen-@$fix/xkeen-@g" \
  -e 's@^PATH=.*@PATH="$fix/bin:$PATH"@' -e "s/ZIP_SHA=.*/ZIP_SHA=$zip/" -e "s/BIN_SHA=[0-9a-f]*/BIN_SHA=$bin/" \
  "$repo/scripts/xkeen/antigoblin-xray.sh" > "$fix/cli"
sed "s@/opt/@$fix/opt/@g" "$init" > "$init.new"
mv "$init.new" "$init"; chmod +x "$init"
cp "$init" "$fix/init-before"
reject() {
  if sh "$fix/cli" install > "$fix/log" 2>&1; then exit 1; fi
  grep -q "$1" "$fix/log" || { cat "$fix/log"; exit 1; }
  test ! -e "$priv"
  cmp "$init" "$fix/init-before"
  cmp "$pkg" "$fix/original"
  test ! -d "$fix/runtime"
}
echo mips > "$fix/arch"
reject Unsupported
echo aarch64 > "$fix/arch"
echo broken > "$fix/archive"
reject 'Archive SHA'
echo archive > "$fix/archive"
cp "$fix/core" "$fix/good"
echo broken >> "$fix/core"
reject 'Binary SHA'
cp "$fix/good" "$fix/core"
touch "$fix/reject"
reject incompatible
rm "$fix/reject"
touch "$fix/broken"
reject 'Restored previous'
rm "$fix/broken"
sh "$fix/cli" install
cmp "$priv" "$fix/core"
test "$(cat "$fix/current")" = "$priv"
touch "$fix/reject"
if sh "$fix/cli" rollback 2>/dev/null; then exit 1; fi
cmp "$priv" "$fix/core"
rm "$fix/reject"
sh "$fix/cli" rollback
cmp "$pkg" "$fix/original"
test "$(cat "$fix/current")" = "$pkg"
test ! -e "$priv"
cmp "$init" "$fix/init-before"
echo "PASS managed Xray architecture, hashes, configs, startup and rollback"

# Exercise the immutable update worker and the legacy installer handoff
# against the same disposable Entware tree. No root or network required.
opt="$fix/opt"
ui="$opt/share/xkeen-manager"
app="$opt/var/run/antigoblin-app-update"
lock=$app.lock
mkdir -p "$app" "$fix/src/AntiGoblin-1.5.0/ui/xkeen-manager"
printf 'PORT=9911\nROUTER_AUTH_HOST=192.168.1.1\n' > "$opt/etc/antigoblin.conf"
echo '{"activeProfileId":"keep"}' > "$ui/xkeen-ui-state.json"
cp "$ui/xkeen-ui-state.json" "$fix/before"
cp "$fix/cli" "$opt/sbin/antigoblin-xray"
cat > "$fix/bin/df" <<'EOF'
#!/bin/sh
printf 'header\nmock 0 0 999999\n'
EOF
cat > "$fix/bin/curl" <<'EOF'
#!/bin/sh
dest=
while [ "$#" -gt 0 ]; do
  case "$1" in -o) dest=$2; shift ;; http*) url=$1 ;; esac
  shift
done
case "$url" in
  http://127.0.0.1:9911/)
    if test -f "$fix/no-ui" && grep -q libexec "$fix/current"; then exit 22; fi
    exit 0 ;;
  https://api.github.com/*) echo '{"tag_name":"v1.5.0","draft":false,"prerelease":false}' > "$dest" ;;
  https://codeload.github.com/*) cp "$fix/source.tar.gz" "$dest" ;;
  https://github.com/XTLS/*) echo download >> "$fix/downloads"; cp "$fix/archive" "$dest" ;;
  *) exit 99 ;;
esac
EOF
chmod +x "$fix/bin/df" "$fix/bin/curl"
# Simulate the old worker calling the new installer's last step. Preserve
# exec in the helper so that PPID is checked exactly as it is on Entware.
awk '/^finish_legacy_update\(\) \{/ {p=1} p {print} p && /^}/ {exit}' "$repo/install.sh" |
  sed "s@/opt/bin/sh@/bin/sh@g; s@/opt/@$opt/@g" > "$fix/legacy"
cat > "$fix/src/AntiGoblin-1.5.0/install.sh" <<'EOF'
#!/bin/sh
set -eu
WORK_DIR=$ANTIGOBLIN_WORK_DIR
UI_PORT=$ANTIGOBLIN_UI_PORT
echo 1.5.0 > "$fix/opt/share/xkeen-manager/VERSION"
. "$fix/legacy"
finish_legacy_update
EOF
echo 1.5.0 > "$fix/src/AntiGoblin-1.5.0/ui/xkeen-manager/VERSION"
tar -czf "$fix/source.tar.gz" -C "$fix/src" AntiGoblin-1.5.0
sed -e "s@/opt/@$opt/@g; s@-C /opt@-C $opt@g" -e 's@^PATH=.*@PATH="$fix/bin:$PATH"@' \
  "$repo/scripts/xkeen/antigoblin-app-update.sh" > "$fix/worker"
job() {
  mkdir "$lock"
  work="$app/job-$1"
  mkdir "$work"
  echo 1.5.0 > "$work/target"
  sh "$fix/worker" worker "$work"
}
echo 1.4.10 > "$ui/VERSION"
touch "$fix/no-ui"
if job rollback; then exit 1; fi
test "$(cat "$ui/VERSION")" = 1.4.10
test ! -e "$priv"
test ! -d "$lock"
cmp "$fix/init-before" "$init"
jq -e '.phase=="failed"' "$app/status.json" >/dev/null
rm "$fix/no-ui"
job new
test "$(cat "$ui/VERSION")" = 1.5.0
cmp "$priv" "$fix/core"
jq -e '.phase=="succeeded" and .message=="updated"' "$app/status.json" >/dev/null
sh "$fix/worker" check | jq -e '.updateAvailable==false' >/dev/null
job current
test "$(wc -l < "$fix/downloads")" -eq 2
sh "$fix/cli" rollback
sh "$fix/worker" check | jq -e '.coreOnly and .updateAvailable' >/dev/null
job core-only
test ! -d "$app/job-core-only/source"
cmp "$priv" "$fix/core"
sh "$fix/cli" rollback
echo mips > "$fix/arch"
echo 1.4.10 > "$ui/VERSION"
job unsupported
test ! -e "$priv"
jq -e '.phase=="succeeded" and .message=="unsupported"' "$app/status.json" >/dev/null
echo aarch64 > "$fix/arch"
mkdir "$lock"
# The parent sh process owns the old worker lock.
sh -c 'echo $$ > "$fix/opt/var/run/antigoblin-app-update.lock/pid"
  ANTIGOBLIN_WORK_DIR="$fix/opt/var/run/antigoblin-app-update/job-old/install-work" ANTIGOBLIN_SRC_DIR="$fix/src" ANTIGOBLIN_UI_PORT=9911 sh "$fix/src/AntiGoblin-1.5.0/install.sh"
  exit $?'
cmp "$priv" "$fix/core"
cmp "$fix/before" "$ui/xkeen-ui-state.json"
cmp "$pkg" "$fix/original"
echo "PASS single update, old worker, core-only, idempotency, unsupported arch, post-start UI rollback"
