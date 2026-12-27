#!/usr/bin/env bash
# Tests for scripts/check-node-image.sh against fixture Dockerfiles and a fixture dist index.
set -uo pipefail
dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
digest=$(printf 'a%.0s' $(seq 64))
cat > "$tmp/index.json" <<JSON
[
  {"version":"v26.15.0","date":"2026-12-07","security":true},
  {"version":"v26.14.0","date":"2026-11-20","security":false},
  {"version":"v26.16.0","date":"2026-12-10","security":false}
]
JSON
echo 26 > "$tmp/nvmrc"
# The installers' runtime: the version of the fixture image, unless a check sets RUNTIME.
runtime() { printf '{"node":{"version":"%s"}}' "$1" > "$tmp/tools.json"; }
export PACKAGING_TOOLS="$tmp/tools.json"
runtime 26.15.0
fails=0
expect() {
  local name="$1" want="$2" from="$3" date="${4:-2026-12-12}"
  printf 'ARG NODE_IMAGE=%s\nFROM ${NODE_IMAGE} AS build\nFROM ${NODE_IMAGE}\n' "$from" > "$tmp/Dockerfile"
  local version="${from#node:}"
  runtime "${RUNTIME:-${version%%-*}}"
  NODE_DIST_INDEX="$tmp/index.json" CHECK_DATE="$date" NVMRC="$tmp/nvmrc" \
    bash "$dir/check-node-image.sh" "$tmp/Dockerfile" >/dev/null 2>&1
  local status=$?
  runtime 26.15.0
  if { [ "$want" = pass ] && [ $status -ne 0 ]; } || { [ "$want" = fail ] && [ $status -eq 0 ]; }; then
    echo "FAIL $name: expected $want, exit $status"
    fails=$((fails + 1))
  fi
}
expect "security release taken at once" pass "node:26.15.0-trixie-slim@sha256:$digest"
expect "release older than 14 days" pass "node:26.14.0-trixie-slim@sha256:$digest"
expect "young release refused" fail "node:26.16.0-trixie-slim@sha256:$digest"
expect "young release accepted after 14 days" pass "node:26.16.0-trixie-slim@sha256:$digest" 2026-12-24
expect "missing digest refused" fail "node:26.15.0-trixie-slim"
expect "major differs from .nvmrc" fail "node:24.21.0-trixie-slim@sha256:$digest"
RUNTIME=26.15.1 expect "the installers bring another version" fail "node:26.15.0-trixie-slim@sha256:$digest"
expect "unknown version refused" fail "node:26.99.0-trixie-slim@sha256:$digest"

printf 'ARG NODE_IMAGE=node:26.15.0-trixie-slim@sha256:%s\nFROM ${NODE_IMAGE}\nFROM debian:trixie-slim\n' "$digest" > "$tmp/Dockerfile"
if NODE_DIST_INDEX="$tmp/index.json" CHECK_DATE=2026-12-12 NVMRC="$tmp/nvmrc" \
  bash "$dir/check-node-image.sh" "$tmp/Dockerfile" >/dev/null 2>&1; then
  echo "FAIL unpinned second FROM: expected fail"
  fails=$((fails + 1))
fi

printf 'ARG NODE_IMAGE=node:26.15.0-trixie-slim@sha256:%s\nFROM ${NODE_IMAGE} AS build\nFROM build AS prod-deps\nFROM ${NODE_IMAGE} AS runtime\n' "$digest" > "$tmp/Dockerfile"
if ! NODE_DIST_INDEX="$tmp/index.json" CHECK_DATE=2026-12-12 NVMRC="$tmp/nvmrc" \
  bash "$dir/check-node-image.sh" "$tmp/Dockerfile" >/dev/null 2>&1; then
  echo "FAIL FROM an earlier stage: expected pass"
  fails=$((fails + 1))
fi

printf 'ARG NODE_IMAGE=node:26.15.0-trixie-slim@sha256:%s\nFROM later AS first\nFROM ${NODE_IMAGE} AS later\n' "$digest" > "$tmp/Dockerfile"
if NODE_DIST_INDEX="$tmp/index.json" CHECK_DATE=2026-12-12 NVMRC="$tmp/nvmrc" \
  bash "$dir/check-node-image.sh" "$tmp/Dockerfile" >/dev/null 2>&1; then
  echo "FAIL FROM a stage defined later: expected fail"
  fails=$((fails + 1))
fi

echo 26.15.0 > "$tmp/nvmrc"
expect "full .nvmrc matches the image" pass "node:26.15.0-trixie-slim@sha256:$digest"
expect "full .nvmrc differs from the image" fail "node:26.14.0-trixie-slim@sha256:$digest"

if [ "$fails" -ne 0 ]; then
  echo "check-node-image tests: $fails failed"
  exit 1
fi
echo "check-node-image tests: all passed"
