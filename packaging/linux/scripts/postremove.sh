#!/bin/sh
# After a removal: the release copies go, the settings and the store stay. "apt purge" removes
# those too; rpm has no purge.
set -e
case "${1:-}" in
  remove | 0)
    rm -rf /opt/evtivity-lc
    [ ! -d /run/systemd/system ] || systemctl daemon-reload || true
    ;;
  purge)
    rm -rf /opt/evtivity-lc /etc/evtivity-lc /var/lib/evtivity-lc \
      /var/lib/evtivity-lc-updater /var/lib/evtivity-lc-updates
    for user in evtivity-lc-updater evtivity-lc; do userdel "$user" 2> /dev/null || true; done
    groupdel evtivity-lc 2> /dev/null || true
    ;;
esac
