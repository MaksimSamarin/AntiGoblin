#!/bin/sh
# npkg calls /opt/etc/initrc on a fresh volume. Keep the normal Entware
# entry point for subsequent starts and stops, including after a remount.
if [ -f /opt/etc/antigoblin.done ]; then
  exec /opt/etc/init.d/rc.unslung "${1:-start}" "${2:-}"
fi
case "${1:-start}" in
  start) exec /bin/sh /opt/etc/init.d/S99antigoblin-firstboot.sh start ;;
esac
