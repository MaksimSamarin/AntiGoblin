#!/bin/sh
# Linux integration test. Run the actual detached worker with a private
# filesystem prefix and a local downloader stub, never the machine's /opt.
set -eu
repo="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
testdir="$(mktemp -d)"
trap 'rm -rf "$testdir"' EXIT
opt="$testdir/opt"
root="$opt/share/xkeen-manager"
dir="$opt/var/run/antigoblin-app-update"
export testdir root opt
mkdir -p "$root" "$opt/var/run" "$opt/bin" "$opt/sbin"
updater="$testdir/antigoblin-app-update.sh"
sed "s@/opt/@$opt/@g; s@-C /opt@-C $opt@g" "$repo/scripts/xkeen/antigoblin-app-update.sh" > "$updater"
chmod 755 "$updater"
cat > "$opt/bin/curl" <<'CURL'
#!/bin/sh
dest=''; url=''
while [ "$#" -gt 0 ]; do
  case "$1" in -o) dest="$2"; shift ;; http*) url="$1" ;; esac
  shift
done
case "$url" in
  https://api.github.com/repos/MaksimSamarin/AntiGoblin/releases/latest)
    [ ! -f "$testdir/network-fail" ] || exit 22
    cp "$testdir/release.json" "$dest" ;;
  https://codeload.github.com/MaksimSamarin/AntiGoblin/tar.gz/refs/tags/v1.3.3)
    cp "$testdir/source.tar.gz" "$dest" ;;
  http://127.0.0.1:8899/) printf '<html>ready</html>' ;;
  *) exit 22 ;;
esac
CURL
chmod 755 "$opt/bin/curl"
printf '1.3.2\r\n' > "$root/VERSION"
printf '{"activeProfileId":"keep","profiles":[{"id":"keep","subscriptions":[{"id":"sub","url":"https://example.test/private-token"}]}]}' > "$root/xkeen-ui-state.json"
cp "$root/xkeen-ui-state.json" "$testdir/state-before"

release() { jq -cn --arg tag "$1" '{tag_name:$tag,draft:false,prerelease:false}' > "$testdir/release.json"; }
release v1.3.1
mkdir -p "$dir"
printf '{"phase":"verifying","message":""}' > "$dir/status.json"
"$updater" status | jq -e '.running==false and .phase=="failed"' >/dev/null
rm -f "$dir/status.json"
"$updater" check | jq -e '.currentVersion=="1.3.2" and .updateAvailable==false' >/dev/null
"$updater" start | jq -e '.running==false' >/dev/null
test ! -d "$dir.lock"
release "v1.3.3;touch $testdir/injected"
if "$updater" check >/dev/null 2>&1; then echo 'malicious tag accepted'; exit 1; fi
test ! -f "$testdir/injected"
touch "$testdir/network-fail"
if "$updater" check >/dev/null 2>&1; then echo 'failed fetch reported success'; exit 1; fi
rm "$testdir/network-fail"
release v1.3.3
mkdir -p "$testdir/source/AntiGoblin-1.3.3/ui/xkeen-manager"
printf '1.3.3\r\n' > "$testdir/source/AntiGoblin-1.3.3/ui/xkeen-manager/VERSION"
cat > "$testdir/source/AntiGoblin-1.3.3/install.sh" <<'INSTALL'
#!/bin/sh
test "$ANTIGOBLIN_FORCE" = 0
sleep 2
if [ -f "$testdir/install-fail" ]; then
  printf '{"corrupt":true}' > "$root"/xkeen-ui-state.json
  printf 'broken' > "$root"/VERSION
  exit 1
fi
test "$ANTIGOBLIN_CORE_BY_WORKER" = 1
printf '%s\n' '#!/bin/sh' 'test "$1" = bundle || exit 1' 'echo unsupported' > "$opt/sbin/antigoblin-xray"
printf '1.3.3\n' > "$root"/VERSION
INSTALL
tar -czf "$testdir/source.tar.gz" -C "$testdir/source" AntiGoblin-1.3.3
"$updater" start | jq -e '.running==true' >/dev/null
"$updater" start | jq -e '.running==true' >/dev/null
test "$(find "$dir" -maxdepth 1 -type d -name 'job-*' | wc -l)" = 1
for n in $(seq 1 25); do
  info="$("$updater" status)"
  printf '%s' "$info" | jq -e '.running==true' >/dev/null || break
  sleep 1
done
printf '%s' "$info" | jq -e '.phase=="succeeded" and .currentVersion=="1.3.3"' >/dev/null
cmp "$testdir/state-before" "$root/xkeen-ui-state.json"
printf '1.3.2\n' > "$root/VERSION"
touch "$testdir/install-fail"
"$updater" start >/dev/null
for n in $(seq 1 30); do
  info="$("$updater" status)"
  printf '%s' "$info" | jq -e '.running==true' >/dev/null || break
  sleep 1
done
printf '%s' "$info" | jq -e '.phase=="failed" and .currentVersion=="1.3.2"' >/dev/null
cmp "$testdir/state-before" "$root/xkeen-ui-state.json"
test ! -d "$dir.lock"
sed "s@/opt/@$opt/@g" "$repo/ui/xkeen-manager/backend/routing.cgi" > "$testdir/routing.cgi"
result="$(printf '{"confirm":true}' | REQUEST_METHOD=POST QUERY_STRING=kind=app-update-start \
  CONTENT_LENGTH=16 CONTENT_TYPE=application/json HTTP_COOKIE='' /bin/sh "$testdir/routing.cgi")"
printf '%s' "$result" | grep -q 'Status: 401'
echo 'PASS: stable release pinning, no downgrade, hostile tag, fetch failure, duplicate start, preserved state, rollback and auth'
