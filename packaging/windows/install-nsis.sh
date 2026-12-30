#!/usr/bin/env bash
# Installs the makensis of packaging/tools.json on a build host (Debian or Ubuntu, x64): the packages
# of Debian, since the ones of Ubuntu are older. An installer made by NSIS before 3.12 lets a local
# user become SYSTEM while SYSTEM runs it (CVE-2026-42171, and CVE-2025-43715 before 3.11). Needs
# curl and node.
set -euo pipefail
tools="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/tools.json"
read -r package snapshot nsis common < <(node -p '
  const { nsis } = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  [nsis.package, nsis.snapshot, nsis.sha256["amd64.deb"], nsis.sha256["common_all.deb"]].join(" ")' "$tools")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
get() {
  curl -fsSL --retry 5 -o "$work/$1" \
    "https://snapshot.debian.org/archive/debian/$snapshot/pool/main/n/nsis/$1"
  echo "$2  $work/$1" | sha256sum -c --quiet
}
get "nsis-common_${package}_all.deb" "$common"
get "nsis_${package}_amd64.deb" "$nsis"
if [ "$(id -u)" -eq 0 ]; then dpkg -i "$work"/*.deb > /dev/null; else sudo dpkg -i "$work"/*.deb > /dev/null; fi
