#!/usr/bin/env bash
# Image smoke test (plan 19.4). Starts the image read-only as the non-root user with the
# fixture bootstrap file: the native module check of plan 7.10 (encrypted SQLite, argon2id),
# the non-root user, then test/smoke/image-smoke.ts (needs Node 26 and npm ci on the host).
#
# Usage: scripts/smoke.sh <image> [platform]
set -euo pipefail
image="${1:?Usage: smoke.sh <image> [platform]}"
platform="${2:-}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
args=(--rm --read-only --tmpfs /tmp -e LC_BOOTSTRAP_FILE=/bootstrap/valid-profile2.json
  -v "$root/test/fixtures/bootstrap:/bootstrap:ro")
if [ -n "$platform" ]; then args+=(--platform "$platform"); fi

native=$(docker run "${args[@]}" "$image" node dist/lib/native-check.js)
if ! printf "%s" "$native" | grep -q '"nativeCheck":"PASS"'; then
  echo "FAIL native module check"
  printf "%s\n" "$native" | tail -5
  exit 1
fi
user=$(docker run "${args[@]}" --entrypoint id "$image" -un)
if [ "$user" != node ]; then
  echo "FAIL image runs as $user, expected node"
  exit 1
fi
# Boot against a CSMS stub with one station, relay, health and a clean stop (test/smoke).
cd "$root"
node --import tsx test/smoke/image-smoke.ts "$image" "$platform"
