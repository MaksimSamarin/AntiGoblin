#!/bin/sh

PATH=/opt/bin:/opt/sbin:/sbin:/bin:/usr/sbin:/usr/bin

DAEMON="/opt/share/xkeen-manager/api/xkeen-selfheal-loop.sh"
PIDFILE="/opt/var/run/antigoblin-selfheal-loop.pid"
CRON_TABLE="/opt/etc/crontab"

is_running() {
  [ -f "$PIDFILE" ] || return 1
  PID="$(cat "$PIDFILE" 2>/dev/null)"
  [ -n "$PID" ] || return 1
  kill -0 "$PID" 2>/dev/null
}

cron_table_is_private() {
  case "$(ls -ld "$CRON_TABLE" 2>/dev/null)" in
    -rw-------*) return 0 ;;
    *) return 1 ;;
  esac
}

restore_cron_table() {
  [ -f "$CRON_TABLE" ] || return 0
  cron_table_is_private && return 0

  # NTFS can present the table as 0775 again on mount. Vixie cron has
  # already ignored it by the time this init script runs after S10cron.
  for cron_init in /opt/etc/init.d/S10cron /opt/etc/init.d/S05crond; do
    [ -x "$cron_init" ] || continue
    [ ! -L "$CRON_TABLE" ] && chmod 600 "$CRON_TABLE" && cron_table_is_private || return 1
    "$cron_init" restart >/dev/null 2>&1
    return $?
  done
  return 0
}

start_loop() {
  mkdir -p /opt/var/run /opt/var/log 2>/dev/null || true
  [ -x "$DAEMON" ] || return 1
  # Both Entware boot and the USB remount hook start this service.
  restore_cron_table || logger -t antigoblin "Could not restore cron schedule; scheduled updates may not run" 2>/dev/null || true

  if is_running; then
    return 0
  fi

  /opt/sbin/start-stop-daemon -S -b -m -p "$PIDFILE" -x "$DAEMON"
  sleep 1
  is_running
}

stop_loop() {
  if [ -f "$PIDFILE" ]; then
    /opt/sbin/start-stop-daemon -K -p "$PIDFILE" 2>/dev/null || true
    rm -f "$PIDFILE" 2>/dev/null || true
  fi
}

case "$1" in
  start)
    start_loop
    ;;
  stop)
    stop_loop
    ;;
  restart)
    stop_loop
    sleep 1
    start_loop
    ;;
  status)
    if is_running; then
      echo "antigoblin-selfheal running"
      exit 0
    fi
    echo "antigoblin-selfheal not running"
    exit 1
    ;;
  *)
    echo "Usage: $0 {start|stop|restart|status}"
    exit 1
    ;;
esac
