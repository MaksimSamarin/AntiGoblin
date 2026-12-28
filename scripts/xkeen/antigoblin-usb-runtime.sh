#!/bin/sh
# Run in a child shell. All inputs come from the same USB image.
set -eu
unset LD_PRELOAD LD_LIBRARY_PATH LD_BIND_NOW
export PATH=/opt/bin:/opt/sbin:/usr/sbin:/usr/bin:/sbin:/bin
cache=/opt/var/opkg-cache
cd "$cache"
mkdir -p /opt/lib/opkg /opt/var/lock /opt/var/run /opt/tmp
[ -s SHA256SUMS ] || { echo "USB package manifest missing"; exit 1; }
echo "Checking USB package checksums"
# Do not leave a partially installed runtime on a corrupt stick.
/opt/bin/busybox sha256sum -c SHA256SUMS >/dev/null || exit 1

# The manifest is topologically sorted. Use one local file per transaction:
# this works even on the initial empty opkg database, without --nodeps.
# Never start a second package manager or enable a default SSH login.
if [ ! -e /opt/etc/passwd ] && [ ! -L /opt/etc/passwd ]; then
  touch /opt/var/run/antigoblin-new-accounts
fi
while read -r digest file; do
  case "$file" in */*|.*|-*|'') echo "Bad USB package name"; exit 1 ;; esac
  [ -f "$file" ] && [ ! -L "$file" ] || exit 1
  name=${file%%_*}
  echo "USB install $name"
  /opt/bin/opkg install "$cache/$file" </dev/null
  if [ "$name" = opt-ndmsv2 ] && [ -f /opt/etc/passwd ] && [ ! -L /opt/etc/passwd ]; then
    # This package ships an account file. On a new installation lock local
    # password logins before enabling any services. Preserve existing users.
    if [ -f /opt/var/run/antigoblin-new-accounts ]; then
      /opt/bin/busybox sed -i 's/^\([^:]*\):[^:]*:/\1:!:/' /opt/etc/passwd
      chmod 644 /opt/etc/passwd
      rm -f /opt/var/run/antigoblin-new-accounts
    fi
  fi
done < SHA256SUMS
/opt/bin/opkg flag hold busybox
/opt/sbin/ldconfig
chmod 1777 /opt/tmp
[ -x /opt/etc/init.d/rc.unslung ] && [ -x /opt/sbin/xray ] &&
  [ -x /opt/bin/jq ] && [ -x /opt/bin/curl ] || {
    echo "USB runtime incomplete"; exit 1;
  }
echo "USB runtime ready"
