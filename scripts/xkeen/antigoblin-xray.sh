#!/bin/sh
# Used by the authenticated update worker and local administrator CLI. No arbitrary URL, version or digest input.
set -eu
umask 077
PATH=/opt/bin:/opt/sbin:/sbin:/bin:/usr/sbin:/usr/bin
. /opt/share/xkeen-manager/api/xkeen-runtime.sh
DIR=/opt/libexec/antigoblin
PACKAGED=/opt/sbin/xray
PRIVATE=$DIR/xray
INIT=/opt/etc/init.d/S24xray
CONF=/opt/etc/xray/configs
APP_LOCK=/opt/var/run/antigoblin-app-update.lock
export XRAY_LOCATION_ASSET=/opt/etc/xray/dat

die() { echo "$1" >&2; exit 1; }
checksum() {
  value="$(sha256sum "$1")" || return 1
  [ "$2" = "${value%% *}" ]
}

# Both values are pinned here after checking the upstream release asset.
release() {
  case "$(uname -s):$(uname -m)" in
    Linux:aarch64|Linux:arm64)
      VERSION=26.11.9
      ARCHIVE=Xray-linux-arm64-v8a.zip
      ZIP_SHA=64ed6858982a7f5eb85d88b811089063bd4f17561f4c8f44e0f1dc8e6f6430be
      BIN_SHA=c2d1e66a130556d32089adcf38202fcb6f9027e41fb456cc2cda9a5fabdc093a ;;
    *) return 1 ;;
  esac
}

# Check existing private binaries before executing them. Keep the previous
# release digest in this allowlist when advancing the pinned version.
trusted_private() {
  [ -f "$PRIVATE" ] && [ ! -L "$PRIVATE" ] && [ -x "$PRIVATE" ] || return 1
  checksum "$PRIVATE" "$BIN_SHA"
}

core_plan() {
  if ! release; then echo unsupported; return; fi
  if [ -e "$PRIVATE" ] || [ -L "$PRIVATE" ]; then
    trusted_private || { echo unknown; return; }
  fi
  current="$("$XRAY_BIN" version 2>/dev/null | awk 'NR==1 {print $2}')"
  awk -v current="$current" -v target="$VERSION" 'BEGIN {
    if(current !~ /^[0-9]+\.[0-9]+\.[0-9]+$/) {print "unknown";exit}
    split(current,c,".");split(target,t,".")
    for(i=1;i<=3;i++) {
      if(c[i]+0<t[i]+0) {print "upgrade";exit}
      if(c[i]+0>t[i]+0) break
    }
    print "current"
  }'
}

verify_panel() {
  [ "$bundle" = 1 ] || return 0
  curl --noproxy '*' -fsS --connect-timeout 3 --max-time 10 "http://127.0.0.1:$port/" >/dev/null
}

validate() {
  "$1" run -test -confdir "$CONF" >/dev/null 2>&1
}

# The same new process must own REDIRECT, SOCKS and the UDP relay.
ready_pid() {
  netstat -lnptu 2>/dev/null | awk '
    $NF ~ /^[0-9]+\/xray$/ {
      if ($1 ~ /^tcp/ && $4 ~ /:61219$/) redirect=$NF
      if ($1 ~ /^tcp/ && $4 ~ /:61080$/) socks=$NF
      if ($1 ~ /^udp/ && $4 ~ /:62640$/) relay=$NF
    }
    END {if (redirect && redirect==socks && socks==relay) {split(redirect,a,"/");print a[1]}}'
}

restart_and_verify() {
  before="$(ready_pid)"
  "$INIT" restart >/dev/null 2>&1 || return 1
  for attempt in 1 2 3 4 5 6 7 8 9 10 11 12; do
    pid="$(ready_pid)"
    if [ -n "$pid" ] && [ "$pid" != "$before" ] &&
       [ "$(readlink -f "/proc/$pid/exe")" = "$(readlink -f "$1")" ]; then
      sleep 2
      [ "$(ready_pid)" = "$pid" ] && return 0
    fi
    sleep 1
  done
  return 1
}

prepare_init() {
  # Entware rc.func launches $PROCS via PATH. Limit the change to S24xray.
  [ -f "$INIT" ] && [ ! -L "$INIT" ] && [ -x "$INIT" ] &&
    grep -qx 'PROCS=xray' "$INIT" &&
    grep -qx 'ARGS="run -confdir /opt/etc/xray/configs"' "$INIT" &&
    grep -qx 'export XRAY_LOCATION_ASSET=/opt/etc/xray/dat' "$INIT" &&
    grep -qxF '. /opt/etc/init.d/rc.func' "$INIT" || return 1
  grep -qxF 'export PATH="/opt/libexec/antigoblin:$PATH"' "$INIT" && return 0
  cp -p "$INIT" "$WORK/init-copy" && mv "$WORK/init-copy" "$WORK/init" &&
    awk '$0 == ". /opt/etc/init.d/rc.func" {print "export PATH=\"/opt/libexec/antigoblin:$PATH\""} {print}' "$INIT" > "$INIT.new-$$" &&
    sh -n "$INIT.new-$$" && chmod 755 "$INIT.new-$$" && mv "$INIT.new-$$" "$INIT"
}

restore_init() {
  [ -f "$WORK/init" ] || return 0
  cp -p "$WORK/init" "$INIT.new-$$" && mv "$INIT.new-$$" "$INIT"
}

remove_override() {
  # Remove only our PATH entry, retaining later edits by the operator.
  [ -f "$INIT" ] && [ ! -L "$INIT" ] && [ -x "$INIT" ] || return 1
  grep -qxF 'export PATH="/opt/libexec/antigoblin:$PATH"' "$INIT" || return 0
  cp -p "$INIT" "$WORK/init-copy" && mv "$WORK/init-copy" "$WORK/init" &&
    awk '$0 != "export PATH=\"/opt/libexec/antigoblin:$PATH\""' "$INIT" > "$INIT.new-$$" &&
    sh -n "$INIT.new-$$" && chmod 755 "$INIT.new-$$" && mv "$INIT.new-$$" "$INIT"
}

recover() {
  if [ "$mode" = install ]; then
    if [ -f "$WORK/previous" ]; then
      mv "$WORK/previous" "$PRIVATE" || return 1
    elif [ -e "$PRIVATE" ]; then
      mv "$PRIVATE" "$WORK/rejected" || return 1
    fi
  elif [ -f "$WORK/previous" ]; then
    mv "$WORK/previous" "$PRIVATE" || return 1
  fi
  restore_init && restart_and_verify "$XRAY_BIN"
}

cleanup() {
  rc=$?
  set +e
  trap - EXIT
  trap '' INT TERM HUP
  if [ "$pending" = 1 ]; then
    if recover; then
      echo "Restored previous Xray and verified listeners" >&2
    else
      echo "Recovery failed. Check S24xray. Backup retained in $WORK" >&2
      keep=1
    fi
    rc=1
  fi
  if [ "$pending" = 0 ] && [ "$rc" != 0 ] && ! restore_init; then
    echo "Cannot restore init. Backup retained in $WORK" >&2
    keep=1
  fi
  if [ "$keep" = 0 ]; then
    rm -f "$INIT.new-$$"
    rm -rf "$WORK"
  fi
  if [ "$locked" = 1 ]; then xkeen_lock_release; fi
  if [ "$app_locked" = 1 ]; then rm -f "$APP_LOCK/pid"; rmdir "$APP_LOCK"; fi
  exit "$rc"
}

mode="${1:-status}"
bundle=0
case "$mode" in
  status) echo "$XRAY_BIN"; "$XRAY_BIN" version | head -1; exit 0 ;;
  plan) core_plan; exit 0 ;;
  bundle)
    # Only the owner of the application update lock may delegate its lock.
    [ "$(cat "$APP_LOCK/pid" 2>/dev/null)" = "$PPID" ] || die "No parent update job"
    bundle=1
    port="${2:-}"
    case "$port" in ''|*[!0-9]*|??????*) die "Invalid UI port" ;; esac
    [ "$port" -gt 0 ] && [ "$port" -le 65535 ] || die "Invalid UI port"
    case "$(core_plan)" in
      unsupported) verify_panel || die "Panel unavailable"; echo unsupported; exit 0 ;;
      current) mode=verify ;;
      upgrade) mode=install ;;
      *) die "Unrecognised Xray build" ;;
    esac
    release ;;
  install|rollback) release || die "Unsupported architecture. Keeping installed Xray." ;;
  *) die "Usage: antigoblin-xray status|install|rollback" ;;
esac
[ -x "$PACKAGED" ] || die "Missing package Xray"
mkdir -p "$DIR"
[ ! -L "$DIR" ] && [ ! -L "$PRIVATE" ] || die "Unexpected symlink"
WORK="$(mktemp -d "$DIR/.stage-XXXXXX")"
pending=0; locked=0; app_locked=0; keep=0
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
if [ "$mode" = install ]; then
  if [ -e "$PRIVATE" ]; then
    [ "$bundle" = 1 ] && trusted_private || die "Private core already present"
  fi
  command -v unzip >/dev/null && command -v sha256sum >/dev/null || die "Need unzip and sha256sum"
  curl -fsSL --proto '=https' --proto-redir '=https' --max-time 180 --max-filesize 67108864 \
    -o "$WORK/core.zip" "https://github.com/XTLS/Xray-core/releases/download/v$VERSION/$ARCHIVE" || die "Download failed"
  checksum "$WORK/core.zip" "$ZIP_SHA" || die "Archive SHA-256 mismatch"
  candidate=$WORK/xray
  unzip -p "$WORK/core.zip" xray > "$candidate" && checksum "$candidate" "$BIN_SHA" || die "Binary SHA-256 mismatch"
  chmod 755 "$candidate"
  [ "$("$candidate" version | awk 'NR==1 {print $2}')" = "$VERSION" ] || die "Unexpected Xray version"
elif [ "$mode" = rollback ]; then
  trusted_private || die "Unknown private core"
  candidate=$PACKAGED
else
  candidate=$XRAY_BIN
fi

if [ "$bundle" = 0 ]; then
  mkdir "$APP_LOCK" || die "App update busy"
  app_locked=1
  echo $$ > "$APP_LOCK/pid"
fi
for attempt in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if xkeen_lock_acquire; then locked=1; break; fi
  sleep 1
done
[ "$locked" = 1 ] || die "Runtime busy"
[ ! -d /tmp/xkeen-subscription-refresh.lock ] || die "Subscription refresh busy"
[ -n "$(ready_pid)" ] || die "Current Xray listeners not ready"
[ "$(readlink -f "/proc/$(ready_pid)/exe")" = "$(readlink -f "$XRAY_BIN")" ] || die "Unexpected running core"
validate "$XRAY_BIN" && validate "$candidate" || die "Current configuration incompatible. Keep current Xray."
if [ "$mode" = verify ]; then
  if [ "$XRAY_BIN" = "$PRIVATE" ]; then prepare_init || die "Unexpected Xray init"; fi
  verify_panel || die "Panel unavailable"
  echo current
  exit 0
elif [ "$mode" = install ]; then
  if [ "$XRAY_BIN" = "$PRIVATE" ]; then
    trusted_private && cp -p "$PRIVATE" "$WORK/previous" || die "Cannot save previous core"
  else
    [ ! -e "$PRIVATE" ] || die "Private core changed"
  fi
  prepare_init || die "Unexpected Xray init or private core"
  pending=1
  mv "$candidate" "$PRIVATE"
  target=$PRIVATE
else
  checksum "$PRIVATE" "$BIN_SHA" || die "Private core changed"
  pending=1
  mv "$PRIVATE" "$WORK/previous"
  remove_override || die "Cannot restore package init"
  target=$PACKAGED
fi
restart_and_verify "$target" || die "Xray startup failed"
verify_panel || die "Panel unavailable after Xray restart"
pending=0
if [ "$bundle" = 1 ]; then echo updated; exit 0; fi
echo "Verified Xray at $target"
