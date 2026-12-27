#!/bin/sh
# After an install or upgrade: deb "postinst configure", rpm "%posttrans" (after the files of the
# old package are gone). Changes no setting, and never restarts the controller: the updater does
# that when no station charges.
set -e
exists() { grep -q "^$2:" "/etc/$1"; }

exists group evtivity-lc || groupadd --system evtivity-lc
for user in evtivity-lc evtivity-lc-updater; do
  exists passwd "$user" || useradd --system --gid evtivity-lc --no-create-home \
    --home-dir "/var/lib/$user" --shell /usr/sbin/nologin \
    --comment "EVtivity Local Controller" "$user"
done
install -d -o root -g evtivity-lc -m 2750 /etc/evtivity-lc
install -d -o root -g root -m 0700 /etc/evtivity-lc/credentials
install -d -o evtivity-lc -g evtivity-lc -m 0750 /var/lib/evtivity-lc
install -d -o evtivity-lc-updater -g evtivity-lc -m 2770 /var/lib/evtivity-lc-updates
install -d -o evtivity-lc-updater -g evtivity-lc -m 0750 /var/lib/evtivity-lc-updater

echo "EVtivity Local Controller"
/opt/evtivity-lc/bin/evtivity-lc updater stage-package

running=no
[ ! -d /run/systemd/system ] || running=yes
[ "$running" = no ] || systemctl daemon-reload
if [ -f /etc/evtivity-lc/bootstrap.json ]; then
  if [ "$running" = yes ]; then
    systemctl enable --quiet evtivity-lc.service evtivity-lc-updater.service
    # The updater of this package from now on; the controller only when it does not run.
    systemctl restart evtivity-lc-updater.service
    systemctl start evtivity-lc.service
  fi
else
  echo
  echo "Set it up next:"
  echo "  for any CSMS:          sudo evtivity-lc setup"
  echo "  for an EVtivity CSMS:  sudo evtivity-lc setup --csms <address> --code <setup code>"
fi
