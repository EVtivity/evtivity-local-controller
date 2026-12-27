#!/usr/bin/env bash
# Builds the .deb and .rpm from the payloads of packaging/build-payload.mjs.
#
# Usage: packaging/linux/build.sh <x64|arm64>...
# Env: OUT (default packaging/out), LC_KEYS (default packaging/keys/release-keys.json),
#      LC_VERSION (default package.json), LC_GPG_KEY_FILE with NFPM_PASSPHRASE (signs both; unsigned without).
# Needs node and the nfpm of packaging/tools.json (install-nfpm.sh; https://nfpm.goreleaser.com).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
[ $# -gt 0 ] || { sed -n '2,8p' "$0"; exit 2; }
want=$(node -p 'JSON.parse(require("node:fs").readFileSync("packaging/tools.json", "utf8")).nfpm.version')
have=$(nfpm --version 2> /dev/null | sed -n -E 's/^GitVersion:[[:space:]]*v?//p')
[ "$have" = "$want" ] || { echo "nfpm $want needed, found ${have:-none}"; exit 1; }
out=${OUT:-packaging/out}
LC_VERSION=${LC_VERSION:-$(sed -n -E 's/^  "version": "([^"]+)",$/\1/p' package.json)}
export LC_VERSION LC_KEYS=${LC_KEYS:-packaging/keys/release-keys.json}
export LC_GPG_KEY_FILE=${LC_GPG_KEY_FILE:-}
for arch in "$@"; do
  case "$arch" in
    x64) LC_ARCH=amd64 rpm=x86_64 ;;
    arm64) LC_ARCH=arm64 rpm=aarch64 ;;
    *) echo "unknown architecture $arch"; exit 2 ;;
  esac
  export LC_ARCH LC_PAYLOAD="$out/linux-$arch"
  [ -d "$LC_PAYLOAD" ] || { echo "$LC_PAYLOAD is missing: run packaging/build-payload.mjs"; exit 1; }
  nfpm package -f packaging/linux/nfpm.yaml -p deb \
    -t "$out/evtivity-lc_${LC_VERSION}_$LC_ARCH.deb" > /dev/null
  nfpm package -f packaging/linux/nfpm.yaml -p rpm \
    -t "$out/evtivity-lc-$LC_VERSION-1.$rpm.rpm" > /dev/null
  echo "$out/evtivity-lc_${LC_VERSION}_$LC_ARCH.deb"
  echo "$out/evtivity-lc-$LC_VERSION-1.$rpm.rpm"
done
