#!/usr/bin/env bash
# Tests for scripts/refresh-vendor.sh (LCD-75). Runs a copy of the script in a throwaway
# controller repository against a local stand-in for the public CSMS repository
# (EVTIVITY_CSMS_REPO) whose stage script writes two small packages. npm runs offline. Prints one
# line per failure and a summary.
set -uo pipefail
dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

fails=0
expect() {
  local name="$1" expected="$2" actual="$3"
  if [ "$expected" != "$actual" ]; then
    echo "FAIL $name: expected '$expected', got '$actual'"
    fails=$((fails + 1))
  fi
}
expect_output() {
  local name="$1" needle="$2" haystack="$3"
  if [[ "$haystack" != *"$needle"* ]]; then
    echo "FAIL $name: output lacks '$needle':"
    printf '%s\n' "$haystack" | sed 's/^/    /'
    fails=$((fails + 1))
  fi
}

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid
export npm_config_offline=true npm_config_cache="$TMP/npm-cache" npm_config_userconfig="$TMP/npmrc-empty"
: > "$TMP/npmrc-empty"

# Stand-in for the public CSMS repository: a workspace root, the two packages and a stage script
# that writes each package with the root version, as scripts/stage-shared-packages.mjs does.
CSMS="$TMP/csms"
mkdir -p "$CSMS/scripts" "$CSMS/packages/ocpp-protocol" "$CSMS/packages/load-rules"
csms_version() {
  printf '{"name":"csms","version":"%s","private":true,"workspaces":["packages/*"]}\n' "$1" > "$CSMS/package.json"
}
csms_version 0.1.55-beta.1
for pkg in ocpp-protocol load-rules; do
  printf '{"name":"@evtivity/%s","version":"0.0.0"}\n' "$pkg" > "$CSMS/packages/$pkg/package.json"
done
cat > "$CSMS/scripts/stage-shared-packages.mjs" << 'EOF'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const out = process.argv[process.argv.indexOf('--out') + 1];
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
for (const pkg of ['ocpp-protocol', 'load-rules']) {
  mkdirSync(`${out}/${pkg}/dist`, { recursive: true });
  writeFileSync(`${out}/${pkg}/package.json`, JSON.stringify({ name: `@evtivity/${pkg}`, version, main: 'dist/index.js' }));
  writeFileSync(`${out}/${pkg}/dist/index.js`, `export const built = '${version}';\n`);
}
EOF
git init -q -b main "$CSMS"
(cd "$CSMS" && npm install --package-lock-only --no-audit --no-fund --loglevel=error > /dev/null)
git -C "$CSMS" add -A
git -C "$CSMS" commit -q -m init
git -C "$CSMS" tag v0.1.55-beta.1
git -C "$CSMS" tag v0.1.55-beta.2 # the tag of another version than the root package.json
export EVTIVITY_CSMS_REPO="$CSMS"

# A controller repository with the beta.1 tarballs of an older release and a stray file.
LC="$TMP/lc"
mkdir -p "$LC/scripts" "$LC/vendor" "$TMP/old"
cp "$dir/refresh-vendor.sh" "$dir/release-version.sh" "$LC/scripts/"
for pkg in ocpp-protocol load-rules; do
  mkdir -p "$TMP/old/$pkg"
  printf '{"name":"@evtivity/%s","version":"0.1.54"}\n' "$pkg" > "$TMP/old/$pkg/package.json"
  (cd "$TMP/old/$pkg" && npm pack --loglevel=error --pack-destination "$LC/vendor" > /dev/null)
done
touch "$LC/vendor/stray.tgz"
cat > "$LC/package.json" << 'EOF'
{
  "name": "evtivity-local-controller",
  "version": "0.0.0",
  "private": true,
  "dependencies": {
    "@evtivity/load-rules": "file:vendor/evtivity-load-rules-0.1.54.tgz",
    "@evtivity/ocpp-protocol": "file:vendor/evtivity-ocpp-protocol-0.1.54.tgz"
  }
}
EOF
(cd "$LC" && npm install --package-lock-only --no-audit --no-fund --loglevel=error > /dev/null)
git init -q -b main "$LC"
git -C "$LC" add -A
git -C "$LC" commit -q -m init

run() { (cd "$LC" && bash scripts/refresh-vendor.sh "$@" 2>&1); }

out=$(run)
expect "no tag refused" 1 "$?"
out=$(run v0.1.55-alpha.1)
expect "invalid tag refused" 1 "$?"
out=$(run v0.1.56-beta.1)
expect "missing CSMS tag refused" 1 "$?"
expect_output "missing CSMS tag message" "could not clone the CSMS release v0.1.56-beta.1" "$out"
expect "tree unchanged after a missing tag" "" "$(git -C "$LC" status --porcelain)"
out=$(run v0.1.55-beta.2)
expect "CSMS version mismatch refused" 1 "$?"
expect_output "CSMS version mismatch message" "carries version 0.1.55-beta.1, expected 0.1.55-beta.2" "$out"
expect "tree unchanged after a version mismatch" "" "$(git -C "$LC" status --porcelain)"

out=$(NODE_AUTH_TOKEN=not-used run v0.1.55-beta.1)
expect "refresh at the tag" 0 "$?"
expect "vendor holds the two new tarballs only" \
  "evtivity-load-rules-0.1.55-beta.1.tgz evtivity-ocpp-protocol-0.1.55-beta.1.tgz" \
  "$(cd "$LC/vendor" && ls | paste -sd ' ' -)"
expect "package.json pins" \
  "file:vendor/evtivity-load-rules-0.1.55-beta.1.tgz file:vendor/evtivity-ocpp-protocol-0.1.55-beta.1.tgz" \
  "$(node -p 'const d = require(process.argv[1]).dependencies; d["@evtivity/load-rules"] + " " + d["@evtivity/ocpp-protocol"]' "$LC/package.json")"
expect "lock versions" "0.1.55-beta.1 0.1.55-beta.1" \
  "$(node -p 'const p = require(process.argv[1]).packages; p["node_modules/@evtivity/load-rules"].version + " " + p["node_modules/@evtivity/ocpp-protocol"].version' "$LC/package-lock.json")"
expect "tarball built from the tag" "export const built = '0.1.55-beta.1';" \
  "$(tar -xzOf "$LC/vendor/evtivity-load-rules-0.1.55-beta.1.tgz" package/dist/index.js)"
expect_output "versions printed" "@evtivity/ocpp-protocol@0.1.55-beta.1 file:vendor/evtivity-ocpp-protocol-0.1.55-beta.1.tgz sha512-" "$out"
(cd "$LC" && bash scripts/release-version.sh release_check_shared_packages v0.1.55-beta.1 > /dev/null 2>&1)
expect "release gate passes after the refresh" 0 "$?"

if [ "$fails" -ne 0 ]; then
  echo "refresh-vendor tests: $fails failed"
  exit 1
fi
echo "refresh-vendor tests: all passed"
