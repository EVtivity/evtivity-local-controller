#!/bin/sh
# Before a removal (deb "remove", rpm 0). An upgrade (deb "upgrade", rpm 1) stops nothing.
set -e
case "${1:-}" in
  remove | 0)
    [ ! -d /run/systemd/system ] ||
      systemctl disable --now --quiet evtivity-lc.service evtivity-lc-updater.service || true
    ;;
esac
