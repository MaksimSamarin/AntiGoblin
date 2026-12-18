#!/bin/sh

PATH="/opt/bin:/opt/sbin:/sbin:/usr/sbin:/bin:/usr/bin:$PATH"

LOG_PATH="/opt/var/log/xkeen-selfheal.log"
HEALTH_LOG_PATH="/opt/var/log/xkeen-health.log"
XRAY_BIN="/opt/sbin/xray"
SING_BOX_BIN="/opt/sbin/sing-box"
SING_BOX_INIT="/opt/etc/init.d/S24antigoblin-singbox"
XRAY_ASSET_DIR="/opt/etc/xray/dat"
XRAY_CONF_DIR="/opt/etc/xray/configs"
SING_BOX_CONF="/opt/etc/sing-box/xkeen.json"
STATE_PATH="/opt/share/xkeen-manager/xkeen-ui-state.json"
# LOCK_DIR/LOCK_PID_FILE come from xkeen-runtime.sh (XKEEN_LOCK_*).
# Kept for legacy references (health rotate log paths).
HEALTH_STAMP_FILE="/tmp/xkeen-health-last.ts"
XRAY_RESTART_STAMP_FILE="/tmp/xkeen-xray-restart-last.ts"
LOG_ROTATE_INTERVAL_SEC=86400
LOG_ROTATE_STAMP_FILE="/tmp/xkeen-log-rotate-last.ts"
RUNTIME_DIR="/opt/share/xkeen-manager/runtime"
UDP_ROUTE_SET="xkeen_udp_route"
XKEEN_MARK=""
XRAY_PID=""
XRAY_FD_COUNT=0
XRAY_FD_LIMIT=0
XRAY_FD_WARN_THRESHOLD=400
XRAY_FD_CRITICAL_THRESHOLD=600
XRAY_FD_CRITICAL_STREAK_REQUIRED=3
XRAY_REMOTE_HOST=""
XRAY_REMOTE_PORT=0
XRAY_REMOTE_IP=""
XRAY_REMOTE_TOTAL_COUNT=0
XRAY_REMOTE_ESTABLISHED_COUNT=0
XRAY_REMOTE_FIN_WAIT_COUNT=0
XRAY_REMOTE_ORPHAN_FIN_WAIT_COUNT=0
XRAY_REMOTE_FIN_WAIT_WARN_THRESHOLD=20
XRAY_REMOTE_FIN_WAIT_CRITICAL_THRESHOLD=50
XRAY_REMOTE_FIN_WAIT_STREAK_REQUIRED=3
XRAY_REMOTE_ORPHAN_FIN_CRITICAL_THRESHOLD=30
MEM_AVAILABLE_KB=0
MEM_TOTAL_KB=0
CONNTRACK_COUNT=0
CONNTRACK_MAX=0
HEALTH_PROBE_OK=0
HEALTH_STATUS="ok"
XRAY_FD_CRITICAL_STREAK_FILE="/tmp/xkeen-xray-fd-critical-streak"
XRAY_REMOTE_FIN_WAIT_STREAK_FILE="/tmp/xkeen-xray-remote-fin-wait-streak"
XRAY_START_FAIL_STREAK_FILE="/tmp/xkeen-xray-start-fail-streak"
XRAY_START_BACKOFF_STAMP_FILE="/tmp/xkeen-xray-start-backoff.ts"
XRAY_FAILOVER_RECOVERY_FILE="/tmp/xkeen-xray-failover-recovery"

XKEEN_RUNTIME_LOG="$LOG_PATH"
if [ -f "/opt/share/xkeen-manager/api/xkeen-runtime.sh" ]; then
  . "/opt/share/xkeen-manager/api/xkeen-runtime.sh"
elif [ -f "$(dirname "$0")/xkeen-runtime.sh" ]; then
  . "$(dirname "$0")/xkeen-runtime.sh"
fi

find_cron_init() {
  for candidate in /opt/etc/init.d/S10cron /opt/etc/init.d/S05crond; do
    [ -x "$candidate" ] && { printf '%s\n' "$candidate"; return 0; }
  done
  return 1
}

cron_running() {
  ps | grep -E '[[:space:]](cron|crond)([[:space:]]|$)' | grep -v grep >/dev/null 2>&1
}

needs_repair=0
force_mode=0

if [ "$1" = "--force" ]; then
  force_mode=1
fi

log() {
  printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1" >> "$LOG_PATH"
}

health_log() {
  printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1" >> "$HEALTH_LOG_PATH"
}

has_rule() {
  "$@" >/dev/null 2>&1
}

get_xkeen_mark() {
  type xkeen_get_mark >/dev/null 2>&1 && xkeen_get_mark
}

get_default_wan_iface() {
  type xkeen_default_wan_iface >/dev/null 2>&1 && xkeen_default_wan_iface
}

next_xkeen_policy_name() {
  type xkeen_next_policy_name >/dev/null 2>&1 && xkeen_next_policy_name
}

ensure_xkeen_policy() {
  type xkeen_ensure_policy >/dev/null 2>&1 && xkeen_ensure_policy
}

ensure_xkeen_mark() {
  type xkeen_ensure_mark >/dev/null 2>&1 || return 1
  xkeen_ensure_mark
}

xray_ready() {
  netstat -lnpt 2>/dev/null | grep -q ':61219 '
}

xray_relay_ready() {
  # SS-relay 62640 is used for UDP-over-shadowsocks from sing-box (TPROXY
  # UDP → sing-box → SS-relay UDP → xray VLESS outbound). Check the UDP
  # socket, not TCP — TCP is opened as a side effect of the same inbound
  # but not what we actually rely on for the datapath.
  netstat -lnpu 2>/dev/null | grep -q '127.0.0.1:62640 '
}

singbox_ready() {
  [ -x "$SING_BOX_BIN" ] || return 1
  [ -f "$SING_BOX_CONF" ] || return 1
  if type xkeen_tproxy_ready >/dev/null 2>&1; then
    xkeen_tproxy_ready
    return $?
  fi
  netstat -lnpu 2>/dev/null | grep -q ':61221 '
}

tproxy_ready() {
  singbox_ready
}

ensure_tproxy_module() {
  type xkeen_ensure_tproxy_module >/dev/null 2>&1 && xkeen_ensure_tproxy_module
}

get_xray_pid() {
  PID="$(netstat -lnpt 2>/dev/null | /opt/bin/awk '/:61219 / && /\/xray/ { split($NF, p, "/"); print p[1]; exit }')"
  [ -n "$PID" ] && { printf '%s\n' "$PID"; return 0; }

  for PID in $(pidof xray 2>/dev/null); do
    CMDLINE="$(tr '\0' ' ' < "/proc/$PID/cmdline" 2>/dev/null || true)"
    case "$CMDLINE" in
      *" -test "*) continue ;;
    esac
    printf '%s\n' "$PID"
    return 0
  done
}

ensure_xray_init_confdir() {
  INIT="/opt/etc/init.d/S24xray"
  [ -f "$INIT" ] || return 0
  # The stock Entware init ships ARGS="run -confdir /opt/etc/$PROCS" — the
  # path is spelled through the $PROCS variable, not as a literal "xray".
  # Matching only the literal form silently skipped the patch on every such
  # router, leaving S24xray pointing at /opt/etc/xray where no *.json lives
  # (they are in configs/), so xray could not be started via its init script
  # and did not survive a reboot. Accept both spellings; leave custom paths.
  grep -qE 'ARGS="run -confdir /opt/etc/(xray|\$PROCS|xray/configs)"' "$INIT" 2>/dev/null || return 0
  # The init must also export the Geo asset directory before rc.func starts
  # Xray. Otherwise a profile with geosite:/geoip: rules exits on a missing
  # /opt/sbin/geosite.dat, and boot or `S24xray restart` leaves TCP down.
  ADD_ASSETS=0
  if ! grep -qx 'export XRAY_LOCATION_ASSET=/opt/etc/xray/dat' "$INIT" 2>/dev/null \
      && grep -q '^\. /opt/etc/init\.d/rc\.func' "$INIT" 2>/dev/null; then
    ADD_ASSETS=1
  fi
  if grep -q 'ARGS="run -confdir /opt/etc/xray/configs"' "$INIT" 2>/dev/null && [ "$ADD_ASSETS" = 0 ]; then
    return 0
  fi
  # Keep the first backup: it is the stock init before any AntiGoblin patch.
  [ -e "$INIT.bak-antigoblin-confdir" ] || cp "$INIT" "$INIT.bak-antigoblin-confdir" 2>/dev/null || true
  # Atomic swap via mv. The old `cat tmp > INIT` did truncate+write in two
  # steps; if killed between them, INIT would be left empty and xray would
  # not start on next boot. `mv` is atomic within a filesystem.
  # The pipeline status is awk's: verify the result so a failed sed can
  # never replace the init with an empty file.
  if sed -E 's#ARGS="run -confdir /opt/etc/(xray|\$PROCS)"#ARGS="run -confdir /opt/etc/xray/configs"#' "$INIT" \
      | awk -v add="$ADD_ASSETS" '
          add == 1 && /^\. \/opt\/etc\/init\.d\/rc\.func/ { print "export XRAY_LOCATION_ASSET=/opt/etc/xray/dat"; add = 0 }
          { print }
        ' > "$INIT.tmp" \
      && grep -q 'ARGS="run -confdir /opt/etc/xray/configs"' "$INIT.tmp" \
      && chmod 755 "$INIT.tmp" 2>/dev/null \
      && mv "$INIT.tmp" "$INIT"; then
    health_log "action=xray_init_patch file=$INIT confdir=/opt/etc/xray/configs assets=/opt/etc/xray/dat"
  else
    rm -f "$INIT.tmp" 2>/dev/null || true
  fi
}

get_xray_remote_endpoint() {
  XRAY_REMOTE_HOST=""
  XRAY_REMOTE_PORT=0
  XRAY_REMOTE_IP=""

  if command -v jq >/dev/null 2>&1 && [ -f "$XRAY_CONF_DIR/04_outbounds.json" ]; then
    # FIN_WAIT and TCP conntrack cleanup are meaningful only on the TCP leg.
    XRAY_ALPN="$(jq -r '.outbounds[]? | select(.tag == "vless-reality") | if .protocol == "hysteria" then "h3" else .streamSettings.tlsSettings.alpn[0] // "" end' "$XRAY_CONF_DIR/04_outbounds.json" 2>/dev/null)"
    if [ "$XRAY_ALPN" = h3 ]; then
      XRAY_REMOTE_HOST="$(jq -r '.outbounds[]? | select(.tag == "vless-reality") | .streamSettings.xhttpSettings.extra.downloadSettings | select(.tlsSettings.alpn[0]=="h2") | .address // empty' "$XRAY_CONF_DIR/04_outbounds.json" 2>/dev/null)"
      XRAY_REMOTE_PORT="$(jq -r '.outbounds[]? | select(.tag == "vless-reality") | .streamSettings.xhttpSettings.extra.downloadSettings.port // 0' "$XRAY_CONF_DIR/04_outbounds.json" 2>/dev/null)"
      [ -n "$XRAY_REMOTE_HOST" ] || XRAY_REMOTE_PORT=0
    else
      XRAY_REMOTE_HOST="$(jq -r '.outbounds[]? | select(.tag == "vless-reality") | .settings.vnext[0].address // .settings.address // empty' "$XRAY_CONF_DIR/04_outbounds.json" 2>/dev/null | head -n 1)"
      XRAY_REMOTE_PORT="$(jq -r '.outbounds[]? | select(.tag == "vless-reality") | .settings.vnext[0].port // .settings.port // 0' "$XRAY_CONF_DIR/04_outbounds.json" 2>/dev/null | head -n 1)"
    fi
  fi

  case "$XRAY_REMOTE_PORT" in
    ''|*[!0-9]*) XRAY_REMOTE_PORT=0 ;;
  esac

  if [ -n "$XRAY_REMOTE_HOST" ]; then
    # Use the cached, timeout-guarded resolver from xkeen-runtime.sh
    # instead of a fresh synchronous nslookup — the value is used from
    # inside `flush_vpn_conntrack` (called under the selfheal lock) and
    # from every capture_health_metrics tick.
    if type xkeen_resolve_ipv4 >/dev/null 2>&1; then
      XRAY_REMOTE_IP="$(xkeen_resolve_ipv4 "$XRAY_REMOTE_HOST" | head -n 1)"
    else
      XRAY_REMOTE_IP="$(nslookup "$XRAY_REMOTE_HOST" 2>/dev/null | /opt/bin/awk '
        /^Name:/ { seen_name=1; next }
        seen_name && /^Address [0-9]+: / { print $3; exit }
        seen_name && /^Address: / { print $2; exit }
      ' | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' | head -n 1)"
    fi
  fi
}

capture_xray_remote_socket_metrics() {
  XRAY_REMOTE_TOTAL_COUNT=0
  XRAY_REMOTE_ESTABLISHED_COUNT=0
  XRAY_REMOTE_FIN_WAIT_COUNT=0
  XRAY_REMOTE_ORPHAN_FIN_WAIT_COUNT=0

  [ -n "$XRAY_PID" ] || return 0
  [ "${XRAY_REMOTE_PORT:-0}" -gt 0 ] || return 0

  if [ -n "$XRAY_REMOTE_IP" ]; then
    # Match remote endpoint on the address field, not anywhere on the line —
    # otherwise the source-address field of an unrelated socket would count.
    XRAY_REMOTE_ORPHAN_FIN_WAIT_COUNT="$(netstat -anp 2>/dev/null | /opt/bin/awk -v ep="${XRAY_REMOTE_IP}:${XRAY_REMOTE_PORT}" '
      ($4 == ep || $5 == ep) && ($6 == "FIN_WAIT1" || $6 == "FIN_WAIT2") && $NF == "-" { c++ }
      END { print c+0 }
    ')"
  fi

  # PID/xray on the last field only. `grep "${PID}/xray"` substring-matches
  # e.g. 4567/xray inside 14567/xray, and inflates counts when a similar
  # PID appears.
  SOCKET_LINES="$(netstat -anp 2>/dev/null | /opt/bin/awk -v pid="$XRAY_PID" -v port=":${XRAY_REMOTE_PORT}" '
    $1 ~ /^tcp/ && $NF == pid "/xray" && ($4 ~ (port "$") || $5 ~ (port "$")) { print }
  ')"
  [ -n "$SOCKET_LINES" ] || return 0

  XRAY_REMOTE_TOTAL_COUNT="$(printf '%s\n' "$SOCKET_LINES" | sed '/^[[:space:]]*$/d' | wc -l | tr -d ' ')"
  XRAY_REMOTE_ESTABLISHED_COUNT="$(printf '%s\n' "$SOCKET_LINES" | grep -c 'ESTABLISHED' || true)"
  XRAY_REMOTE_FIN_WAIT_COUNT="$(printf '%s\n' "$SOCKET_LINES" | grep -E -c 'FIN_WAIT1|FIN_WAIT2' || true)"
}

capture_health_metrics() {
  XRAY_PID="$(get_xray_pid)"
  XRAY_FD_COUNT=0
  XRAY_FD_LIMIT=0
  XRAY_REMOTE_TOTAL_COUNT=0
  XRAY_REMOTE_ESTABLISHED_COUNT=0
  XRAY_REMOTE_FIN_WAIT_COUNT=0
  XRAY_REMOTE_ORPHAN_FIN_WAIT_COUNT=0
  MEM_AVAILABLE_KB=0
  MEM_TOTAL_KB=0
  CONNTRACK_COUNT=0
  CONNTRACK_MAX=0
  HEALTH_PROBE_OK=0
  HEALTH_STATUS="ok"

  get_xray_remote_endpoint

  if [ -n "$XRAY_PID" ] && [ -d "/proc/$XRAY_PID/fd" ]; then
    XRAY_FD_COUNT="$(ls "/proc/$XRAY_PID/fd" 2>/dev/null | wc -l | tr -d ' ')"
    XRAY_FD_LIMIT="$(grep 'Max open files' "/proc/$XRAY_PID/limits" 2>/dev/null | /opt/bin/awk '{ print $4; exit }')"
    case "$XRAY_FD_LIMIT" in
      ''|unlimited) XRAY_FD_LIMIT=0 ;;
    esac
  fi

  MEM_AVAILABLE_KB="$(grep '^MemAvailable:' /proc/meminfo 2>/dev/null | /opt/bin/awk '{ print $2; exit }')"
  MEM_TOTAL_KB="$(grep '^MemTotal:' /proc/meminfo 2>/dev/null | /opt/bin/awk '{ print $2; exit }')"
  CONNTRACK_COUNT="$(cat /proc/sys/net/netfilter/nf_conntrack_count 2>/dev/null || echo 0)"
  CONNTRACK_MAX="$(cat /proc/sys/net/netfilter/nf_conntrack_max 2>/dev/null || echo 0)"

  if [ -n "$XRAY_PID" ] && xray_ready; then
    HEALTH_PROBE_OK=1
  else
    HEALTH_PROBE_OK=0
  fi

  capture_xray_remote_socket_metrics

  if [ "${XRAY_FD_COUNT:-0}" -ge "$XRAY_FD_CRITICAL_THRESHOLD" ]; then
    HEALTH_STATUS="fd_critical"
    return 0
  fi
  if [ "${XRAY_FD_COUNT:-0}" -ge "$XRAY_FD_WARN_THRESHOLD" ]; then
    HEALTH_STATUS="fd_warn"
  fi

  if [ "${XRAY_REMOTE_FIN_WAIT_COUNT:-0}" -ge "$XRAY_REMOTE_FIN_WAIT_CRITICAL_THRESHOLD" ]; then
    HEALTH_STATUS="vpn_fin_critical"
    return 0
  fi
  if [ "${XRAY_REMOTE_FIN_WAIT_COUNT:-0}" -ge "$XRAY_REMOTE_FIN_WAIT_WARN_THRESHOLD" ] && [ "$HEALTH_STATUS" = "ok" ]; then
    HEALTH_STATUS="vpn_fin_warn"
  fi

  if [ "${XRAY_REMOTE_ORPHAN_FIN_WAIT_COUNT:-0}" -ge "$XRAY_REMOTE_ORPHAN_FIN_CRITICAL_THRESHOLD" ]; then
    HEALTH_STATUS="vpn_orphan_fin_critical"
    return 0
  fi
  if [ "${XRAY_REMOTE_ORPHAN_FIN_WAIT_COUNT:-0}" -ge "$XRAY_REMOTE_FIN_WAIT_WARN_THRESHOLD" ] && [ "$HEALTH_STATUS" = "ok" ]; then
    HEALTH_STATUS="vpn_orphan_fin_warn"
  fi

  if [ "${CONNTRACK_MAX:-0}" -gt 0 ]; then
    CT_PCT=$(( CONNTRACK_COUNT * 100 / CONNTRACK_MAX ))
    if [ "$CT_PCT" -ge 95 ]; then
      HEALTH_STATUS="conntrack_critical"
      return 0
    fi
    if [ "$CT_PCT" -ge 85 ] && [ "$HEALTH_STATUS" = "ok" ]; then
      HEALTH_STATUS="conntrack_warn"
    fi
  fi

  if [ "${MEM_TOTAL_KB:-0}" -gt 0 ]; then
    MEM_AVAIL_PCT=$(( MEM_AVAILABLE_KB * 100 / MEM_TOTAL_KB ))
    if [ "$MEM_AVAIL_PCT" -le 5 ]; then
      HEALTH_STATUS="mem_critical"
      return 0
    fi
    if [ "$MEM_AVAIL_PCT" -le 10 ] && [ "$HEALTH_STATUS" = "ok" ]; then
      HEALTH_STATUS="mem_warn"
    fi
  fi
}

maybe_log_health() {
  NOW_TS="$(date +%s)"
  LAST_TS="$(cat "$HEALTH_STAMP_FILE" 2>/dev/null || echo 0)"

  if [ "$HEALTH_STATUS" != "ok" ] || [ $(( NOW_TS - LAST_TS )) -ge 300 ]; then
    health_log "status=$HEALTH_STATUS pid=${XRAY_PID:-0} probe=$HEALTH_PROBE_OK fd=${XRAY_FD_COUNT:-0}/${XRAY_FD_LIMIT:-0} mem_kb=${MEM_AVAILABLE_KB:-0}/${MEM_TOTAL_KB:-0} conntrack=${CONNTRACK_COUNT:-0}/${CONNTRACK_MAX:-0} vpn_remote=${XRAY_REMOTE_HOST:-unknown}:${XRAY_REMOTE_PORT:-0} vpn_ip=${XRAY_REMOTE_IP:-unknown} vpn_sock=${XRAY_REMOTE_ESTABLISHED_COUNT:-0}/${XRAY_REMOTE_FIN_WAIT_COUNT:-0}/${XRAY_REMOTE_TOTAL_COUNT:-0} vpn_orphan_fin=${XRAY_REMOTE_ORPHAN_FIN_WAIT_COUNT:-0}"
    printf '%s\n' "$NOW_TS" > "$HEALTH_STAMP_FILE"
  fi
}

update_fd_critical_streak() {
  STREAK=0
  if [ -f "$XRAY_FD_CRITICAL_STREAK_FILE" ]; then
    STREAK="$(cat "$XRAY_FD_CRITICAL_STREAK_FILE" 2>/dev/null || echo 0)"
  fi
  case "$STREAK" in
    ''|*[!0-9]*) STREAK=0 ;;
  esac

  if [ "$HEALTH_STATUS" = "fd_critical" ]; then
    STREAK=$((STREAK + 1))
    printf '%s\n' "$STREAK" > "$XRAY_FD_CRITICAL_STREAK_FILE"
  else
    rm -f "$XRAY_FD_CRITICAL_STREAK_FILE" 2>/dev/null || true
    STREAK=0
  fi

  XRAY_FD_CRITICAL_STREAK="$STREAK"
}

update_remote_fin_wait_streak() {
  STREAK=0
  if [ -f "$XRAY_REMOTE_FIN_WAIT_STREAK_FILE" ]; then
    STREAK="$(cat "$XRAY_REMOTE_FIN_WAIT_STREAK_FILE" 2>/dev/null || echo 0)"
  fi
  case "$STREAK" in
    ''|*[!0-9]*) STREAK=0 ;;
  esac

  if [ "$HEALTH_STATUS" = "vpn_fin_critical" ]; then
    STREAK=$((STREAK + 1))
    printf '%s\n' "$STREAK" > "$XRAY_REMOTE_FIN_WAIT_STREAK_FILE"
  else
    rm -f "$XRAY_REMOTE_FIN_WAIT_STREAK_FILE" 2>/dev/null || true
    STREAK=0
  fi

  XRAY_REMOTE_FIN_WAIT_STREAK="$STREAK"
}

restart_xray_allowed() {
  NOW_TS="$(date +%s)"
  LAST_TS="$(cat "$XRAY_RESTART_STAMP_FILE" 2>/dev/null || echo 0)"
  [ $(( NOW_TS - LAST_TS )) -ge 300 ]
}

mark_xray_restarted() {
  date +%s > "$XRAY_RESTART_STAMP_FILE"
}


rotate_log_if_large() {
  FILE="$1"
  MAX_BYTES="$2"
  [ -f "$FILE" ] || return 0
  SIZE="$(wc -c < "$FILE" 2>/dev/null)"
  case "$SIZE" in
    ''|*[!0-9]*) return 0 ;;
  esac
  [ "$SIZE" -gt "$MAX_BYTES" ] || return 0
  KEEP_BYTES=$((MAX_BYTES / 2))
  TMP="${FILE}.rotate.tmp"
  if tail -c "$KEEP_BYTES" "$FILE" > "$TMP" 2>/dev/null && : > "$FILE" 2>/dev/null && dd if="$TMP" of="$FILE" bs=65536 2>/dev/null; then
    health_log "action=log_rotate file=$FILE old_size=$SIZE new_size=$KEEP_BYTES"
    rm -f "$TMP" 2>/dev/null || true
  else
    rm -f "$TMP" 2>/dev/null || true
  fi
}

maybe_rotate_logs() {
  NOW_TS="$(date +%s)"
  LAST_TS="$(cat "$LOG_ROTATE_STAMP_FILE" 2>/dev/null || echo 0)"
  case "$LAST_TS" in
    ''|*[!0-9]*) LAST_TS=0 ;;
  esac
  [ $((NOW_TS - LAST_TS)) -ge "$LOG_ROTATE_INTERVAL_SEC" ] || return 0

  rotate_log_if_large "/opt/var/log/xray/access.log"     20971520
  rotate_log_if_large "/opt/var/log/xray/error.log"      20971520
  rotate_log_if_large "/opt/var/log/xray-manual.log"     20971520
  rotate_log_if_large "/opt/var/log/sing-box-xkeen.log"   5242880
  rotate_log_if_large "/opt/var/log/xkeen-selfheal.log"   5242880
  rotate_log_if_large "/opt/var/log/xkeen-health.log"    10485760
  rotate_log_if_large "/opt/var/log/xkeen-sysctl.log"     1048576
  rotate_log_if_large "/opt/var/log/xkeen-geodata.log"    5242880
  rotate_log_if_large "/opt/var/log/xkeen-subscription-refresh.log" 5242880

  trim_backups "/opt/etc/xray/configs"            "*.bak-ui-*" 5
  trim_backups "/opt/share/xkeen-manager"         "xkeen-ui-state.json.bak-ui-*" 5
  trim_backups "/opt/share/xkeen-manager"         "xkeen-ui-state.json.bak-sub-auto-*" 5

  # Garbage-collect DNS cache in the same daily rotate — otherwise
  # /tmp/xkeen-dns-cache/ grows unbounded on tmpfs across subscription
  # churn and typos.
  type xkeen_dns_cache_gc >/dev/null 2>&1 && xkeen_dns_cache_gc

  printf '%s\n' "$NOW_TS" > "$LOG_ROTATE_STAMP_FILE"
}

# Keep only the N most recent backup files matching <pattern> in <dir>.
# Older ones get removed. Used to stop *.bak-ui-* from accumulating
# unbounded after every UI save.
trim_backups() {
  DIR="$1"
  PATTERN="$2"
  KEEP="$3"
  [ -d "$DIR" ] || return 0
  case "$KEEP" in
    ''|*[!0-9]*) return 0 ;;
  esac
  # shellcheck disable=SC2012
  REMOVED=0
  ls -t "$DIR"/$PATTERN 2>/dev/null | tail -n +"$((KEEP + 1))" | while IFS= read -r f; do
    [ -n "$f" ] || continue
    rm -f "$f" 2>/dev/null && REMOVED=$((REMOVED + 1))
  done
  COUNT="$(ls "$DIR"/$PATTERN 2>/dev/null | wc -l | tr -d ' ')"
  health_log "action=trim_backups dir=$DIR pattern=$PATTERN keep=$KEEP remaining=$COUNT"
}

flush_vpn_conntrack() {
  # Reuse the values already captured by capture_health_metrics; avoid a
  # second synchronous nslookup while holding the selfheal lock.
  if [ -z "$XRAY_REMOTE_IP" ] || [ "${XRAY_REMOTE_PORT:-0}" -le 0 ]; then
    get_xray_remote_endpoint
  fi
  [ -n "$XRAY_REMOTE_IP" ] || return 0
  [ "${XRAY_REMOTE_PORT:-0}" -gt 0 ] || return 0

  if ! command -v conntrack >/dev/null 2>&1; then
    health_log "action=conntrack_flush_skipped reason=missing_conntrack_tools vpn_ip=$XRAY_REMOTE_IP vpn_port=$XRAY_REMOTE_PORT"
    return 0
  fi

  conntrack -D -p tcp -d "$XRAY_REMOTE_IP" --dport "$XRAY_REMOTE_PORT" >/dev/null 2>&1 || true
  conntrack -D -p tcp -s "$XRAY_REMOTE_IP" --sport "$XRAY_REMOTE_PORT" >/dev/null 2>&1 || true
  health_log "action=conntrack_flush vpn_ip=$XRAY_REMOTE_IP vpn_port=$XRAY_REMOTE_PORT"
}

udp_route_config_enabled() {
  type xkeen_udp_config_enabled >/dev/null 2>&1 && xkeen_udp_config_enabled
}

udp_route_has_entries() {
  type xkeen_ipset_has_members >/dev/null 2>&1 && xkeen_ipset_has_members "$UDP_ROUTE_SET"
}

apply_udp_route() {
  type xkeen_apply_udp_route >/dev/null 2>&1 && xkeen_apply_udp_route
}

check_runtime() {
  ensure_xkeen_mark || needs_repair=1
  has_rule iptables -t nat -S xkeen || needs_repair=1
  [ -n "$XKEEN_MARK" ] && has_rule iptables -t nat -C PREROUTING -m connmark --mark "0x$XKEEN_MARK" -m conntrack ! --ctstate INVALID -j xkeen || needs_repair=1
  has_rule iptables -t nat -C xkeen -d 224.0.0.0/4 -j RETURN || needs_repair=1
  has_rule iptables -t nat -C xkeen -d 255.255.255.255/32 -j RETURN || needs_repair=1
  has_rule iptables -t nat -C xkeen -p tcp -m set --match-set xkeen_bypass dst -j RETURN || needs_repair=1
  has_rule iptables -t nat -C xkeen -p tcp -j REDIRECT --to-ports 61219 || needs_repair=1
  has_rule iptables -t nat -C xkeen -j RETURN || needs_repair=1
  has_rule ipset list xkeen_bypass || needs_repair=1
  if command -v ip6tables >/dev/null 2>&1 && [ -n "$XKEEN_MARK" ]; then
    has_rule ip6tables -C FORWARD -m connmark --mark "0x$XKEEN_MARK" -j REJECT --reject-with icmp6-port-unreachable || needs_repair=1
  fi
  if has_rule iptables -t filter -S xkeen_udp443_block; then
    needs_repair=1
  fi
  if udp_route_config_enabled && ! has_rule ipset list "$UDP_ROUTE_SET"; then
    needs_repair=1
  fi
  HAS_TARGETED_UDP=0
  has_rule ipset list "$UDP_ROUTE_SET" && udp_route_has_entries && HAS_TARGETED_UDP=1
  HAS_QUIC_UDP=0
  type xkeen_quic_config_enabled >/dev/null 2>&1 && xkeen_quic_config_enabled && HAS_QUIC_UDP=1
  if [ "$HAS_TARGETED_UDP" = "1" ]; then
    [ -n "$XKEEN_MARK" ] && has_rule iptables -t mangle -C PREROUTING -m connmark --mark "0x$XKEEN_MARK" -m conntrack ! --ctstate INVALID -p udp -m set --match-set "$UDP_ROUTE_SET" dst -j xkeen_udp_route || needs_repair=1
    has_rule iptables -t mangle -C xkeen_udp_route -p udp --dport 53 -j RETURN || needs_repair=1
  fi
  if [ "$HAS_QUIC_UDP" = "1" ]; then
    [ -n "$XKEEN_MARK" ] && has_rule iptables -t mangle -C PREROUTING -m connmark --mark "0x$XKEEN_MARK" -m conntrack ! --ctstate INVALID -p udp --dport 443 -j xkeen_quic_route || needs_repair=1
    iptables -t mangle -S PREROUTING 2>/dev/null | tail -n 1 | grep -q 'xkeen_quic_route' || needs_repair=1
  elif [ "$HAS_TARGETED_UDP" = "1" ]; then
    iptables -t mangle -S PREROUTING 2>/dev/null | tail -n 1 | grep -q 'xkeen_udp_route' || needs_repair=1
  fi
  if [ "$HAS_TARGETED_UDP" = "1" ] || [ "$HAS_QUIC_UDP" = "1" ]; then
    ip rule show | grep -qE "fwmark ${XKEEN_UDP_MARK:-0x111}(/${XKEEN_UDP_MARK:-0x111})? (lookup|table) ${XKEEN_UDP_TABLE:-111}" || needs_repair=1
    xray_relay_ready || needs_repair=1
    tproxy_ready || needs_repair=1
  fi
  [ ! -f "$XRAY_FAILOVER_RECOVERY_FILE" ] || needs_repair=1
  xray_ready || needs_repair=1
  capture_health_metrics
  maybe_log_health
  update_fd_critical_streak
  update_remote_fin_wait_streak
  [ "$HEALTH_PROBE_OK" -eq 1 ] || needs_repair=1
  case "$HEALTH_STATUS" in
    mem_critical|conntrack_critical)
      needs_repair=1
      ;;
  esac
  if [ "$HEALTH_STATUS" = "fd_critical" ] && [ "${XRAY_FD_CRITICAL_STREAK:-0}" -ge "$XRAY_FD_CRITICAL_STREAK_REQUIRED" ]; then
    needs_repair=1
  fi
  if [ "$HEALTH_STATUS" = "vpn_fin_critical" ] && [ "${XRAY_REMOTE_FIN_WAIT_STREAK:-0}" -ge "$XRAY_REMOTE_FIN_WAIT_STREAK_REQUIRED" ]; then
    needs_repair=1
  fi
  if [ "$HEALTH_STATUS" = "vpn_orphan_fin_critical" ]; then
    needs_repair=1
  fi
}

repair_hooks() {
  if type xkeen_repair_hooks >/dev/null 2>&1; then
    xkeen_repair_hooks
    # Capture the real return code BEFORE the command substitution
    # below — an assignment resets $?, and the `|| printf` clause always
    # succeeds, so `return $?` at the end would silently be 0 even when
    # xkeen_repair_hooks failed. That masked repair failures from
    # `repair_runtime`, which then reported "repair done".
    HOOKS_RC=$?
    XKEEN_MARK="$(xkeen_get_mark 2>/dev/null || printf '%s' "$XKEEN_MARK")"
    return $HOOKS_RC
  fi

  log "repair failed: xkeen-runtime.sh is not loaded"
  return 1
}

dump_xray_diagnostics() {
  [ -n "$XRAY_PID" ] || return 0
  TS="$(date '+%Y%m%d-%H%M%S')"
  DUMP_FILE="/opt/var/log/xray-fd-dump-${TS}.txt"
  {
    printf '=== xray fd diagnostic snapshot %s ===\n' "$TS"
    printf 'trigger: %s\n' "${HEALTH_STATUS:-unknown}"
    printf 'pid: %s\n' "${XRAY_PID:-0}"
    printf 'fd: %s/%s (warn=%s critical=%s)\n' "${XRAY_FD_COUNT:-0}" "${XRAY_FD_LIMIT:-0}" "$XRAY_FD_WARN_THRESHOLD" "$XRAY_FD_CRITICAL_THRESHOLD"
    printf 'mem_kb: %s/%s\n' "${MEM_AVAILABLE_KB:-0}" "${MEM_TOTAL_KB:-0}"
    printf 'conntrack: %s/%s\n' "${CONNTRACK_COUNT:-0}" "${CONNTRACK_MAX:-0}"
    printf 'vpn_remote: %s:%s (%s)\n' "${XRAY_REMOTE_HOST:-unknown}" "${XRAY_REMOTE_PORT:-0}" "${XRAY_REMOTE_IP:-unknown}"
    printf 'vpn_sock: established=%s fin_wait=%s orphan_fin=%s total=%s\n' \
      "${XRAY_REMOTE_ESTABLISHED_COUNT:-0}" \
      "${XRAY_REMOTE_FIN_WAIT_COUNT:-0}" \
      "${XRAY_REMOTE_ORPHAN_FIN_WAIT_COUNT:-0}" \
      "${XRAY_REMOTE_TOTAL_COUNT:-0}"
    printf '\n=== TCP socket states for xray (per state count) ===\n'
    netstat -anp 2>/dev/null | /opt/bin/awk -v pid="$XRAY_PID" '$NF == pid "/xray" && ($1 == "tcp" || $1 == "tcp6") { print $6 }' | sort | uniq -c | sort -rn
    printf '\n=== TCP sockets to VPN remote (full) ===\n'
    if [ -n "$XRAY_REMOTE_IP" ]; then
      netstat -anp 2>/dev/null | /opt/bin/awk -v pid="$XRAY_PID" -v ep="${XRAY_REMOTE_IP}:${XRAY_REMOTE_PORT}" '
        $NF == pid "/xray" && ($4 == ep || $5 == ep) { print }
      ' | head -200
    else
      printf '(vpn remote ip unknown)\n'
    fi
    printf '\n=== All xray TCP sockets (top 200 by recency) ===\n'
    netstat -anp 2>/dev/null | /opt/bin/awk -v pid="$XRAY_PID" '$NF == pid "/xray" { print }' | head -200
    printf '\n=== Last 40 xray-manual.log lines ===\n'
    tail -n 40 "$LOG_PATH" 2>/dev/null
  } > "$DUMP_FILE" 2>&1

  ls -t /opt/var/log/xray-fd-dump-*.txt 2>/dev/null | tail -n +11 | xargs rm -f 2>/dev/null
  health_log "action=fd_dump file=$DUMP_FILE trigger=$HEALTH_STATUS fd=${XRAY_FD_COUNT:-0}/${XRAY_FD_LIMIT:-0} vpn_sock=${XRAY_REMOTE_ESTABLISHED_COUNT:-0}/${XRAY_REMOTE_FIN_WAIT_COUNT:-0}/${XRAY_REMOTE_TOTAL_COUNT:-0}"
}

restart_xray() {
  health_log "action=xray_restart reason=$HEALTH_STATUS pid=${XRAY_PID:-0} fd=${XRAY_FD_COUNT:-0}/${XRAY_FD_LIMIT:-0} mem_kb=${MEM_AVAILABLE_KB:-0}/${MEM_TOTAL_KB:-0} conntrack=${CONNTRACK_COUNT:-0}/${CONNTRACK_MAX:-0} vpn_remote=${XRAY_REMOTE_HOST:-unknown}:${XRAY_REMOTE_PORT:-0} vpn_ip=${XRAY_REMOTE_IP:-unknown} vpn_sock=${XRAY_REMOTE_ESTABLISHED_COUNT:-0}/${XRAY_REMOTE_FIN_WAIT_COUNT:-0}/${XRAY_REMOTE_TOTAL_COUNT:-0} vpn_orphan_fin=${XRAY_REMOTE_ORPHAN_FIN_WAIT_COUNT:-0}"

  case "$HEALTH_STATUS" in
    fd_critical|fd_warn|vpn_fin_critical|vpn_fin_warn|vpn_orphan_fin_warn|vpn_orphan_fin_critical)
      dump_xray_diagnostics
      ;;
  esac

  # LAN IP may have changed (DHCP renew on WAN doesn't move LAN, but a
  # bridge rename or a fresh /opt does). If xray restarts without this, the
  # socks-in UDP-ASSOCIATE reply keeps pointing at a stale IP and every
  # SOCKS5 UDP client on the LAN starts talking to nowhere.
  type xkeen_ensure_socks_inbound_ip >/dev/null 2>&1 && xkeen_ensure_socks_inbound_ip

  # Graceful stop: wait for the old xray process to exit before starting
  # a new one. Fixed `sleep 2` occasionally lost :61219 to a still-alive
  # previous xray at high fd count.
  OLD_XRAY_PID="$XRAY_PID"
  killall xray 2>/dev/null || true
  if [ -n "$OLD_XRAY_PID" ]; then
    j=0
    while [ $j -lt 8 ] && kill -0 "$OLD_XRAY_PID" 2>/dev/null; do
      sleep 1
      j=$((j + 1))
    done
    # PID may have been recycled during the poll window (small BusyBox PID
    # space, churny sh scripts). Verify /proc/<pid>/cmdline still says xray
    # before SIGKILL so we don't shoot an unrelated process.
    if kill -0 "$OLD_XRAY_PID" 2>/dev/null; then
      CMDLINE="$(tr '\0' ' ' < "/proc/$OLD_XRAY_PID/cmdline" 2>/dev/null || true)"
      case "$CMDLINE" in
        *xray*) kill -9 "$OLD_XRAY_PID" 2>/dev/null || true ;;
      esac
    fi
  else
    sleep 2
  fi
  rm -f /opt/var/run/xray-ui.pid /opt/var/run/xray.pid 2>/dev/null || true
  flush_vpn_conntrack
  XRAY_LOCATION_ASSET="$XRAY_ASSET_DIR" XRAY_LOCATION_CONFDIR="$XRAY_CONF_DIR" \
    /opt/sbin/start-stop-daemon -S -b -m -p /opt/var/run/xray-ui.pid -x "$XRAY_BIN" -- run >>"$LOG_PATH" 2>&1
  mark_xray_restarted
  # Poll for :61219 instead of a fixed sleep. On slow flash xray sometimes
  # needs 4-6s to bind, and a fixed sleep 3 caused false "not ready"
  # verdicts → repeated restarts → restart storm below the fd_critical
  # cooldown (which is scoped to fd/vpn_fin, not to "xray didn't bind").
  i=0
  while [ $i -lt 12 ]; do
    netstat -lnpt 2>/dev/null | grep -q ':61219 ' && {
      # Clear BOTH streak and backoff-stamp on success. Streak-only reset
      # left the backoff timestamp alive: `xray_start_backoff_active` kept
      # returning true, and the next real xray fault would be silently
      # skipped by repair_runtime for up to 30 minutes.
      rm -f "$XRAY_START_FAIL_STREAK_FILE" "$XRAY_START_BACKOFF_STAMP_FILE" 2>/dev/null || true
      return 0
    }
    sleep 1
    i=$((i + 1))
  done
  # xray never came up. Track the streak and apply exponential backoff so
  # a persistently broken config doesn't turn selfheal into a restart storm.
  streak="$(cat "$XRAY_START_FAIL_STREAK_FILE" 2>/dev/null || echo 0)"
  case "$streak" in ''|*[!0-9]*) streak=0 ;; esac
  streak=$((streak + 1))
  printf '%s\n' "$streak" > "$XRAY_START_FAIL_STREAK_FILE"
  # Backoff: 60 → 300 → 900 → 1800s max.
  if [ "$streak" -ge 4 ]; then backoff=1800
  elif [ "$streak" -ge 3 ]; then backoff=900
  elif [ "$streak" -ge 2 ]; then backoff=300
  else backoff=60
  fi
  next_ts=$(( $(date +%s) + backoff ))
  printf '%s\n' "$next_ts" > "$XRAY_START_BACKOFF_STAMP_FILE"
  health_log "action=xray_start_backoff streak=$streak backoff_sec=$backoff"
  return 1
}

xray_start_backoff_active() {
  [ -f "$XRAY_START_BACKOFF_STAMP_FILE" ] || return 1
  ts="$(cat "$XRAY_START_BACKOFF_STAMP_FILE" 2>/dev/null || echo 0)"
  case "$ts" in ''|*[!0-9]*) return 1 ;; esac
  [ "$(date +%s)" -lt "$ts" ]
}

restart_singbox() {
  health_log "action=singbox_restart reason=$HEALTH_STATUS"
  if [ -x "$SING_BOX_INIT" ]; then
    "$SING_BOX_INIT" restart >>"$LOG_PATH" 2>&1 || true
  else
    killall sing-box 2>/dev/null || true
    rm -f /opt/var/run/sing-box.pid 2>/dev/null || true
    sleep 1
    [ -x "$SING_BOX_BIN" ] && [ -f "$SING_BOX_CONF" ] && \
      /opt/sbin/start-stop-daemon -S -b -m -p /opt/var/run/sing-box.pid -x "$SING_BOX_BIN" -- run -c "$SING_BOX_CONF" >>"$LOG_PATH" 2>&1 || true
  fi
  # Poll for :61221 bind instead of a flat sleep 2. On slow flash sing-box
  # sometimes needs 3-4s; a fixed sleep let selfheal see !tproxy_ready
  # right after and immediately schedule another restart_singbox → storm.
  i=0
  while [ $i -lt 8 ]; do
    netstat -lnpu 2>/dev/null | grep -q ':61221 ' && return 0
    sleep 1
    i=$((i + 1))
  done
}

repair_runtime() {
  log "repair start"
  ensure_xray_init_confdir

  # The failover job already restored the old configs on disk. Give
  # those configs one immediate start before rebuilding network hooks.
  # A failed recovery returns to the usual restart backoff.
  if [ -f "$XRAY_FAILOVER_RECOVERY_FILE" ]; then
    rm -f "$XRAY_FAILOVER_RECOVERY_FILE" || return 1
    XRAY_PID="$(get_xray_pid)"
    HEALTH_STATUS="failover_rollback"
    if ! restart_xray; then
      log "repair failed: xray did not recover after failover rollback"
      return 1
    fi
  fi

  if ! cron_running; then
    CRON_INIT="$(find_cron_init 2>/dev/null || true)"
    [ -n "$CRON_INIT" ] && "$CRON_INIT" restart >/dev/null 2>&1 || true
  fi

  if ! repair_hooks; then
    log "repair failed: runtime hooks"
    return 1
  fi

  capture_health_metrics
  maybe_log_health

  # If the socks-in inbound settings.ip changed (fresh install, LAN
  # renumber), sentinel below tells us xray must restart to pick it up.
  # Only obey it when xray is currently up — if it's down, the normal
  # xray_ready branch below handles both cases.
  if [ -f /tmp/xkeen-needs-xray-restart ] && xray_ready; then
    if xray_start_backoff_active; then
      health_log "action=xray_restart_skipped reason=start_backoff_active_sentinel"
    else
      log "xray restart needed (socks-in ip changed)"
      restart_xray
    fi
    rm -f /tmp/xkeen-needs-xray-restart 2>/dev/null || true
  fi

  if ! xray_ready || (has_rule ipset list "$UDP_ROUTE_SET" && udp_route_has_entries && ! xray_relay_ready); then
    if xray_start_backoff_active; then
      health_log "action=xray_restart_skipped reason=start_backoff_active"
    else
      log "xray restart needed"
      restart_xray
    fi
    rm -f /tmp/xkeen-needs-xray-restart 2>/dev/null || true
  elif has_rule ipset list "$UDP_ROUTE_SET" && udp_route_has_entries && ! tproxy_ready; then
    log "sing-box tproxy restart needed"
    restart_singbox
  elif [ "$HEALTH_STATUS" = "fd_critical" ] || [ "$HEALTH_STATUS" = "vpn_fin_critical" ]; then
    if restart_xray_allowed; then
      log "xray deep health restart needed: $HEALTH_STATUS"
      restart_xray
    else
      health_log "action=xray_restart_skipped reason=$HEALTH_STATUS cooldown=active"
    fi
  fi

  capture_health_metrics
  maybe_log_health

  if xray_ready && [ "$HEALTH_PROBE_OK" -eq 1 ]; then
    log "repair done"
    return 0
  fi

  log "repair failed"
  return 1
}

# Use the shared lock from xkeen-runtime.sh. If someone else holds it —
# selfheal-loop tick will retry in 15 seconds, no need to force.
if ! xkeen_lock_acquire; then
  exit 0
fi

trap 'xkeen_lock_release' EXIT INT TERM

maybe_rotate_logs

check_runtime

if [ "$force_mode" -eq 1 ] || [ "$needs_repair" -eq 1 ]; then
  repair_runtime
  exit $?
fi

exit 0
