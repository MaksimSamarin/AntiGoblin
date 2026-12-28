#!/bin/sh
# S99antigoblin-firstboot.sh — one-shot AntiGoblin bring-up over a freshly
# unpacked Entware. Installed by the USB installer tarball at
# /opt/etc/init.d/S99antigoblin-firstboot.sh. Runs once, then removes itself.
#
# The USB image includes a minimal opkg, an ordered manifest and all IPKs.
# Verify and install that runtime first. Never race Entware's doinstall.
# A successful install removes the worker and keeps rc.unslung for restarts.
#
# --- Why the `.sh` suffix and the subshell wrapper ---
#
# Entware's rc.unslung iterates /opt/etc/init.d/S* like this:
#
#     case "$i" in
#       *.sh) . $i ;;              # sourced — no execute bit needed
#       *)    [ -x $i ] && $i start ;;
#     esac
#
# On a FAT/NTFS-formatted USB stick the execute bit does not survive npkg's
# extraction, so a plain `S99antigoblin-firstboot` is silently skipped by the
# `[ -x ]` branch — no error, no log line, nothing. Naming the file `*.sh`
# routes us into the `.` (source) branch, which does not care about the mode
# bits. The price is that we run inside rc.unslung's own shell, where a bare
# `exit` would abort the whole init sequence — hence everything below lives
# in a subshell.
#
# /tmp is cleared by a reboot. mkdir also serializes concurrent invocations
# from npkg and a re-entered init. Do not consume stop/status callbacks.
if [ "${1:-start}" = start ] && [ ! -f /opt/etc/antigoblin.done ]; then

(
  DONE_FLAG=/opt/etc/antigoblin.done
  LOG=/opt/var/log/antigoblin-firstboot.log
  STAGED=/opt/share/antigoblin-staged
  OPKG_CACHE=/opt/var/opkg-cache

  PATH=/opt/bin:/opt/sbin:$PATH
  export PATH
  mkdir "${TMPDIR:-/tmp}/antigoblin-usb.lock" 2>/dev/null || exit 0
  trap 'rmdir "${TMPDIR:-/tmp}/antigoblin-usb.lock"' 0
  trap 'exit 1' 1 2 15

  # Idempotency guard — a manual second run (or reboot into `restart`) is a
  # no-op. The final `rm -f` below is the real disarm.
  [ -f "$DONE_FLAG" ] && exit 0

  # Locate ourselves for the self-removal at the end. Both the historical
  # extension-less name and the current `.sh` one are handled so an upgrade
  # over an old installer still disarms correctly.
  SELF=""
  for cand in /opt/etc/init.d/S99antigoblin-firstboot.sh \
              /opt/etc/init.d/S99antigoblin-firstboot; do
    [ -f "$cand" ] && { SELF="$cand"; break; }
  done

  mkdir -p /opt/var/log
  touch "$LOG"
  log() { printf '%s firstboot: %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOG"; }
  die() { log "FATAL: $*"; exit 1; }

  # The bootstrap tools are present before the system is configured.
  # Their availability only permits starting our single installer.
  i=0
  while [ "$i" -lt 360 ]; do
    if [ -x /opt/bin/opkg ] && [ -x /opt/bin/busybox ]; then
      break
    fi
    if [ "$i" -eq 0 ]; then
      log "Entware not ready yet; waiting in background (up to 30 minutes)"
    fi
    sleep 5
    i=$((i + 1))
  done
  [ "$i" -lt 360 ] || die "Entware did not become ready within 30 minutes"

  log "=== AntiGoblin first-boot begin ==="

  # Wait for NDM socket to answer. On cold boot ndmc returns non-zero for a
  # few seconds while NDMS boots. Capped at ~40s — beyond that something is
  # seriously wrong and we should bail rather than hang init forever.
  i=0
  while [ $i -lt 20 ]; do
    if LD_LIBRARY_PATH= ndmc -c 'show version' >/dev/null 2>&1; then
      log "NDM ready after $((i * 2))s"
      break
    fi
    sleep 2
    i=$((i + 1))
  done
  [ $i -lt 20 ] || die "NDM did not respond within 40s"

  # Restore execute bits that a non-POSIX filesystem may have dropped. On
  # ext this is a no-op; on NTFS/FAT it is what makes the staged tree usable.
  # Failures are ignored on purpose — every consumer below is invoked in a
  # bit-independent way, this is belt-and-braces for anything we hand off to.
  chmod 755 "$STAGED/install.sh" 2>/dev/null || true
  chmod 755 /opt/sbin/sing-box 2>/dev/null || true

  if [ -e "$OPKG_CACHE/SHA256SUMS" ] || [ -f "$STAGED/scripts/xkeen/antigoblin-usb-runtime.sh" ]; then
    [ ! -e /opt/etc/init.d/doinstall ] || die "Conflicting Entware bootstrap on this volume"
    /bin/sh "$STAGED/scripts/xkeen/antigoblin-usb-runtime.sh" >>"$LOG" 2>&1 ||
      die "USB package installation failed"
    export ANTIGOBLIN_USB_LOCAL=1
    # LTE and DHCP can still be negotiating when the local install finishes.
    i=0
    until LD_LIBRARY_PATH= ndmc -c 'show interface' 2>/dev/null | grep -Eq 'defaultgw:[[:space:]]+yes'; do
      [ "$i" -lt 90 ] || die "No active WAN for policy creation"
      sleep 2
      i=$((i + 1))
    done
  fi

  # sing-box ships pre-installed at /opt/sbin/sing-box in the USB tarball.
  # install.sh's install_singbox() early-returns when the binary is already
  # present, so this check is really diagnostics: if the tarball was built
  # wrong, we want a clear line in the log rather than silent missing UDP.
  if [ -f /opt/sbin/sing-box ]; then
    # Do not execute the bundled binary here. During the Entware bootstrap its
    # dynamic loader may not be available yet, which can make this harmless
    # diagnostic block firstboot for minutes.
    log "sing-box binary present"
  else
    log "WARN: /opt/sbin/sing-box missing — install.sh will try to download online"
  fi

  # Verify the staged source tree looks intact before handing off. Corrupt
  # tarballs otherwise produce cryptic install.sh errors deep in the run.
  # Deliberately `-f`, not `-x`: we invoke it as `sh install.sh`, so the mode
  # bits are irrelevant, and testing for them broke every NTFS/FAT stick.
  [ -d "$STAGED/ui/xkeen-manager" ] || die "staged tree missing: $STAGED/ui/xkeen-manager (corrupt USB installer?)"
  [ -f "$STAGED/install.sh" ] || die "staged install.sh missing: $STAGED/install.sh"

  log "Running staged install.sh from $STAGED"
  # ANTIGOBLIN_SRC_DIR tells install.sh's fetch_sources to skip the GitHub
  # download and use our local staged tree. install.sh handles everything
  # from here: opkg install (top-up), mkdirs, ensure_xkeen_policy, deploy,
  # start_services.
  ANTIGOBLIN_SRC_DIR="$STAGED" sh "$STAGED/install.sh" >>"$LOG" 2>&1 || \
    die "staged install.sh failed — see $LOG for details"

  # Success — arm the done-flag BEFORE self-removal so that a race (init
  # re-invocation, unlikely but possible) sees the flag and exits early.
  touch "$DONE_FLAG" || die "Cannot mark install complete"
  log "=== AntiGoblin first-boot done, removing self from init.d ==="
  [ -n "$SELF" ] && rm -f "$SELF"

  exit 0
) &

fi

# Swallow the subshell's status: when rc.unslung sources us, a non-zero here
# would leak into its loop. Real failures are recorded in the log and, more
# visibly, by the absence of /opt/etc/antigoblin.done.
true
