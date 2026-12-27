#!/bin/sh
# Removes the EVtivity Local Controller from this Mac: sudo evtivity-lc uninstall [--purge]
# Keeps the settings, the store and the logs; --purge removes them and the accounts too.
set -e
[ "$(id -u)" -eq 0 ] || { echo 'Run this with sudo.' >&2; exit 1; }
state='/Library/Application Support/EVtivity/Local Controller'
firewall=/usr/libexec/ApplicationFirewall/socketfilterfw
for label in com.evtivity.lc com.evtivity.lc.updater com.evtivity.lc.firewall; do
  launchctl bootout "system/$label" 2> /dev/null || true
  rm -f "/Library/LaunchDaemons/$label.plist"
done
for node in /usr/local/evtivity-lc/releases/*/node/bin/node "$state"/updater/releases/*/node/bin/node; do
  [ ! -f "$node" ] || "$firewall" --remove "$node" > /dev/null || true
done
rm -rf /usr/local/evtivity-lc /usr/local/bin/evtivity-lc
pkgutil --forget com.evtivity.lc > /dev/null 2>&1 || true
if [ "${1:-}" = --purge ]; then
  rm -rf "$state" /Library/Logs/EVtivity/local-controller*.log*
  rmdir '/Library/Application Support/EVtivity' /Library/Logs/EVtivity 2> /dev/null || true
  for user in _evtivitylc _evtivitylcupd; do dscl . -delete "/Users/$user" || true; done
  dscl . -delete /Groups/_evtivitylc || true
  echo 'EVtivity Local Controller is removed with its settings and data.'
else
  echo "EVtivity Local Controller is removed. Its settings and data stay in $state."
fi
