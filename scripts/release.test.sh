#!/usr/bin/env bash
# Checks scripts/release.sh refuses to run while no release is planned (RELEASES_ENABLED=false).
set -uo pipefail
dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if grep -q '^RELEASES_ENABLED=false$' "$dir/release.sh"; then
  out=$(bash "$dir/release.sh" v0.1.0 2>&1)
  status=$?
  if [ "$status" -eq 0 ] || ! printf '%s' "$out" | grep -q 'no release is planned yet'; then
    echo "FAIL release.sh ran while RELEASES_ENABLED=false"
    exit 1
  fi
fi
echo "release tests: all passed"
