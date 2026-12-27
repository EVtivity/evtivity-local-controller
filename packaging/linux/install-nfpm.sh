#!/usr/bin/env bash
# Installs the nfpm of packaging/tools.json on a build host (Debian or Ubuntu, x64 or arm64). Needs
# curl and node.
set -euo pipefail
tools="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/tools.json"
arch=$(dpkg --print-architecture)
read -r version hash < <(node -p '
  const { nfpm } = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  `${nfpm.version} ${nfpm.sha256[process.argv[2] + ".deb"]}`' "$tools" "$arch")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
file="$work/nfpm.deb"
curl -fsSL -o "$file" \
  "https://github.com/goreleaser/nfpm/releases/download/v$version/nfpm_${version}_$arch.deb"
echo "$hash  $file" | sha256sum -c --quiet
if [ "$(id -u)" -eq 0 ]; then dpkg -i "$file" > /dev/null; else sudo dpkg -i "$file" > /dev/null; fi
