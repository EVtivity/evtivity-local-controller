#!/usr/bin/env bash
# Image smoke test (plan 19.4). Starts the image read-only as the non-root user with the
# fixture bootstrap file and checks it logs its startup line on the expected Node version.
# It first runs the native module check of plan 7.10 (encrypted SQLite, argon2id).
# Plan task 2.8 adds the CSMS stub and one relayed BootNotification.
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
out=$(docker run "${args[@]}" "$image")
if ! printf '%s' "$out" | grep -q '"msg":"local controller starting"'; then
  echo "FAIL no startup line"
  printf '%s\n' "$out" | tail -5
  exit 1
fi
if ! printf '%s' "$out" | grep -q '"node":"v26\.'; then
  echo "FAIL the image does not run Node 26"
  exit 1
fi
echo "PASS ${platform:-native} image starts read-only as node on Node 26"
