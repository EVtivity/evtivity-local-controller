#!/usr/bin/env bash
# Checks a built macOS package without installing it: its files, owners, scripts and jobs, then the
# controller inside, run from a temporary folder on free ports (test/smoke/native-payload.ts). What
# only a real installation shows stays open: the accounts, launchd, the firewall and Open Anyway.
#
# Usage: packaging/macos/check.sh <package>
set -euo pipefail
package=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
pkgutil --expand-full "$package" "$work/pkg"
tree="$work/pkg/controller.pkg/Payload"
fail() { echo "FAIL $1"; exit 1; }
# Everything in the package belongs to root.
if lsbom -p ug "$work/pkg/controller.pkg/Bom" | grep -qv '^0[[:space:]]*0$'; then
  fail 'a file does not belong to root:wheel'
fi
plutil -lint "$tree"/Library/LaunchDaemons/*.plist > /dev/null || fail 'a launchd job is not valid'
xmllint --noout "$work/pkg/Distribution" || fail 'the distribution file is not valid'
for script in "$work"/pkg/controller.pkg/Scripts/* "$tree/usr/local/evtivity-lc/uninstall.sh" \
  "$tree"/usr/local/evtivity-lc/bin/*; do
  [ -x "$script" ] || fail "$script is not executable"
  sh -n "$script" || fail "$script is not a shell script"
done
codesign --verify --strict "$tree/usr/local/evtivity-lc/package.new/node/bin/node" ||
  fail 'the signature of Node.js is broken'
echo "PASS files, owners, scripts and jobs of $(basename "$package")"
# What postinstall does with it.
mv "$tree/usr/local/evtivity-lc/package.new" "$tree/usr/local/evtivity-lc/package"
node --import tsx test/smoke/native-payload.ts "$tree/usr/local/evtivity-lc"
