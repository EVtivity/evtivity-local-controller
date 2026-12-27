#!/usr/bin/env bash
# Builds the macOS installer package (Apple Silicon, macOS 15 or newer) from the darwin-arm64 payload
# of packaging/build-payload.mjs. Runs on macOS.
#
# The package is not signed: macOS opens it only after Open Anyway in System Settings (plan section
# 6). The Node.js inside keeps the signature of the Node.js Foundation, and the store module the one
# its linker gave it, which is what Apple Silicon needs to run them; both are checked here.
#
# Usage: packaging/macos/build.sh
# Env: OUT (default packaging/out), LC_VERSION (default package.json),
#      LC_KEYS (default packaging/keys/release-keys.json).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
out=${OUT:-packaging/out}
version=${LC_VERSION:-$(sed -n -E 's/^  "version": "([^"]+)",$/\1/p' package.json)}
keys=${LC_KEYS:-packaging/keys/release-keys.json}
payload="$out/darwin-arm64"
[ -d "$payload" ] || { echo "$payload is missing: run packaging/build-payload.mjs darwin-arm64"; exit 1; }
here=packaging/macos
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

codesign --verify --strict "$payload/node/bin/node"
while IFS= read -r module; do codesign --verify --strict "$module"; done \
  < <(find "$payload/app" -name '*.node')

root="$work/root"
mkdir -p "$root/usr/local/evtivity-lc/bin" "$root/usr/local/evtivity-lc/keys" "$root/usr/local/bin" \
  "$root/Library/LaunchDaemons"
cp -R "$payload" "$root/usr/local/evtivity-lc/package.new"
install -m 0755 "$here/evtivity-lc" "$here/firewall-sync" "$root/usr/local/evtivity-lc/bin/"
install -m 0755 "$here/uninstall.sh" "$root/usr/local/evtivity-lc/"
install -m 0644 "$keys" "$root/usr/local/evtivity-lc/keys/release-keys.json"
ln -s ../evtivity-lc/bin/evtivity-lc "$root/usr/local/bin/evtivity-lc"
install -m 0644 "$here"/launchd/*.plist "$root/Library/LaunchDaemons/"
xattr -cr "$root"
pkgbuild --quiet --root "$root" --scripts "$here/scripts" --identifier com.evtivity.lc \
  --version "$version" --ownership recommended "$work/controller.pkg"

# The pages with the style in each (Installer loads no second file) and the license from LICENSE.
resources="$work/resources"
mkdir "$resources"
cp packaging/branding/macos-background.pdf "$resources/background.pdf"
LC_VERSION="$version" node "$here/pages.mjs" "$resources"
sed "s/@VERSION@/$version/g" "$here/distribution.xml" > "$work/distribution.xml"
productbuild --quiet --distribution "$work/distribution.xml" --package-path "$work" \
  --resources "$resources" "$out/evtivity-lc-$version-arm64.pkg"
echo "$out/evtivity-lc-$version-arm64.pkg"
