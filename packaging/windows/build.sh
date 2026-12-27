#!/usr/bin/env bash
# Builds the Windows installers from the payloads of packaging/build-payload.mjs, on Linux or macOS.
# The installers are not signed: Windows shows "Unknown publisher" (plan section 7).
#
# Usage: packaging/windows/build.sh <x64|arm64>...
# Env: OUT (default packaging/out), LC_VERSION (default package.json),
#      LC_KEYS (default packaging/keys/release-keys.json).
# Needs node, curl and makensis (NSIS 3, https://nsis.sourceforge.io; the nsis package of the
# distribution, which its package manager checks).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
[ $# -gt 0 ] || { sed -n '2,9p' "$0"; exit 2; }
# WinSW runs a program as a Windows service (MIT, https://github.com/winsw/winsw).
tool() {
  node -p 'process.argv[2].split("/").reduce((o, k) => o[k], JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).winsw)' \
    packaging/tools.json "$1"
}
winsw=$(tool version)
root=$PWD
out=$(mkdir -p "${OUT:-packaging/out}" && cd "${OUT:-packaging/out}" && pwd)
version=${LC_VERSION:-$(sed -n -E 's/^  "version": "([^"]+)",$/\1/p' package.json)}
keys=${LC_KEYS:-packaging/keys/release-keys.json}
[ "${keys#/}" != "$keys" ] || keys="$root/$keys"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$out/cache"

service() {
  sed -e "s/@ID@/$1/" -e "s/@NAME@/$2/" -e "s/@DESCRIPTION@/$3/" -e "s/@COMMAND@/$4/" \
    -e "s/@FOLDER@/$5/" packaging/windows/service.xml > "$work/$1.xml"
}
service EvtivityLc 'EVtivity Local Controller' \
  'Relays the charging stations of this site to their CSMS and keeps charging going without it.' run data
service EvtivityLcUpdater 'EVtivity Local Controller Updates' \
  'Installs signed releases of the EVtivity Local Controller when no station charges.' \
  'updater loop' updater

for arch in "$@"; do
  case "$arch" in
    x64 | arm64) hash=$(tool "sha256/$arch") ;;
    *) echo "unknown architecture $arch"; exit 2 ;;
  esac
  [ -d "$out/win-$arch" ] || { echo "$out/win-$arch is missing: run packaging/build-payload.mjs"; exit 1; }
  wrapper="$out/cache/WinSW-$winsw-$arch.exe"
  [ -f "$wrapper" ] ||
    curl -fsSL -o "$wrapper" "https://github.com/winsw/winsw/releases/download/v$winsw/WinSW-$arch.exe"
  [ "$(openssl dgst -sha256 -r "$wrapper" | cut -d' ' -f1)" = "$hash" ] ||
    { rm -f "$wrapper"; echo "WinSW $winsw $arch is not the pinned download"; exit 1; }
  file="$out/evtivity-lc-$version-setup-$arch.exe"
  makensis -V2 -NOCD "-DARCH=$arch" "-DVERSION=$version" "-DVERSION4=${version%%-*}.0" \
    "-DPAYLOAD=$out/win-$arch" "-DWINSW=$wrapper" "-DKEYS=$keys" "-DWORK=$work" \
    "-DLICENSE=$root/LICENSE" "-DBRANDING=$root/packaging/branding" "-DHERE=$root/packaging/windows" \
    "-DOUTFILE=$file" packaging/windows/installer.nsi
  echo "$file"
done
