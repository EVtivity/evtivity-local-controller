#!/usr/bin/env bash
# Writes the Node.js part of packaging/tools.json: the runtime of the installers and the hash of each
# platform's official download. The hashes are taken from SHASUMS256.txt only after its signature
# was checked against the Node.js release keys, so the build itself needs nothing but the file.
# Run it when the Node version of docker/Dockerfile moves (scripts/check-node-image.sh compares).
#
# Usage: packaging/update-node-runtime.sh <version>    e.g. 26.15.0. Needs gpgv, curl, jq.
set -euo pipefail
version="${1:?Usage: update-node-runtime.sh <version>}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
for file in SHASUMS256.txt SHASUMS256.txt.sig; do
  curl -fsSL -o "$work/$file" "https://nodejs.org/dist/v$version/$file"
done
curl -fsSL -o "$work/keys.kbx" https://github.com/nodejs/release-keys/raw/HEAD/gpg/pubring.kbx
gpgv --keyring="$work/keys.kbx" "$work/SHASUMS256.txt.sig" "$work/SHASUMS256.txt"
hash_of() {
  local hash
  hash=$(awk -v f="node-v$version-$1" '$2 == f {print $1}' "$work/SHASUMS256.txt")
  [[ "$hash" =~ ^[0-9a-f]{64}$ ]] || { echo "no hash for $1" >&2; exit 1; }
  echo "$hash"
}
tools="$here/tools.json"
jq --arg v "$version" \
  --arg lx "$(hash_of linux-x64.tar.xz)" --arg la "$(hash_of linux-arm64.tar.xz)" \
  --arg wx "$(hash_of win-x64.zip)" --arg wa "$(hash_of win-arm64.zip)" \
  --arg da "$(hash_of darwin-arm64.tar.xz)" \
  '.node = {version: $v, sha256: {"linux-x64": $lx, "linux-arm64": $la, "win-x64": $wx, "win-arm64": $wa, "darwin-arm64": $da}}' \
  "$tools" > "$work/tools.json"
cp "$work/tools.json" "$tools"
echo "tools.json: Node.js $version"
