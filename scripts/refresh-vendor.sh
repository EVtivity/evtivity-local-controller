#!/usr/bin/env bash
set -euo pipefail

# Rebuild the bundled shared packages in vendor/ from a CSMS release (LCD-75).
#
# Usage:
#   scripts/refresh-vendor.sh v0.1.54-beta.4
#
# The controller installs @evtivity/ocpp-protocol and @evtivity/load-rules from the tarballs in
# vendor/, so anyone can clone, install and build it with no token. This script clones the public
# CSMS repository at the release tag into a temporary folder, installs what the two packages need
# there, stages them with the CSMS's own scripts/stage-shared-packages.mjs (compiled with
# TypeScript 7, exports on dist), packs each with `npm pack`, replaces vendor/ with the two
# tarballs, pins package.json to them (`file:vendor/...`), updates package-lock.json and checks the
# result with the release gate (release_check_shared_packages). It needs no token: npm runs with
# no token variable. It prints each package's version and integrity. Run `npm ci` afterwards and
# commit vendor/, package.json and package-lock.json in one commit.
#
# Env: EVTIVITY_CSMS_REPO overrides the public CSMS repository URL (tests use a local repo).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=release-version.sh
source "$SCRIPT_DIR/release-version.sh"

USAGE="Usage: scripts/refresh-vendor.sh vX.Y.Z[-beta.N]"
if [ $# -ne 1 ]; then
  echo "$USAGE"
  exit 1
fi
TAG="$1"
if ! release_tag_is_valid "$TAG"; then
  echo "Error: invalid version $TAG. $RELEASE_TAG_HELP"
  exit 1
fi
VERSION="${TAG#v}"

cd "$(git rev-parse --show-toplevel)"
unset NODE_AUTH_TOKEN NPM_TOKEN GITHUB_TOKEN GH_TOKEN

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
LOG="$WORK/refresh.log"
fail() {
  echo "Error: $1"
  if [ -s "$LOG" ]; then tail -20 "$LOG"; fi
  exit 1
}

echo "Cloning $RELEASE_CSMS_REPO at $TAG..."
git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$TAG" \
  "$RELEASE_CSMS_REPO" "$WORK/csms" > "$LOG" 2>&1 ||
  fail "could not clone the CSMS release $TAG from $RELEASE_CSMS_REPO."
CSMS_VERSION=$(node -p 'require(process.argv[1]).version' "$WORK/csms/package.json")
if [ "$CSMS_VERSION" != "$VERSION" ]; then
  fail "the CSMS at $TAG carries version $CSMS_VERSION, expected $VERSION."
fi

echo "Building the shared packages..."
(cd "$WORK/csms" && npm ci --no-audit --no-fund --loglevel=error --ignore-scripts \
  --include-workspace-root --workspace packages/ocpp-protocol --workspace packages/load-rules) \
  > "$LOG" 2>&1 || fail "npm ci in the CSMS at $TAG failed."
(cd "$WORK/csms" && node scripts/stage-shared-packages.mjs --out "$WORK/stage" --dry-run) \
  > "$LOG" 2>&1 || fail "staging the shared packages failed."
mkdir "$WORK/packs"
for dir in "$WORK/stage"/*/; do
  (cd "$dir" && npm pack --ignore-scripts --loglevel=error --pack-destination "$WORK/packs") \
    > "$LOG" 2>&1 || fail "npm pack in $dir failed."
done
for name in "${RELEASE_SHARED_PACKAGES[@]}"; do
  file="$(printf '%s' "${name#@}" | tr / -)-$VERSION.tgz"
  [ -f "$WORK/packs/$file" ] || fail "the CSMS at $TAG did not build $file."
done

echo "Replacing vendor/..."
rm -rf vendor
mkdir vendor
cp "$WORK/packs"/*.tgz vendor/
RELEASE_VERSION="$VERSION" node -e '
  const fs = require("fs");
  const version = process.env.RELEASE_VERSION;
  const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
  for (const name of process.argv.slice(1)) {
    pkg.dependencies[name] = `file:vendor/${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
  }
  fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
  // Drop the old lock entries of the shared packages and their nested dependencies, so npm records
  // the new tarballs and resolves their dependencies again, even when the file names are unchanged.
  const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
  for (const name of process.argv.slice(1)) {
    for (const key of Object.keys(lock.packages)) {
      if (key === `node_modules/${name}` || key.startsWith(`node_modules/${name}/`)) delete lock.packages[key];
    }
  }
  fs.writeFileSync("package-lock.json", JSON.stringify(lock, null, 2) + "\n");
' "${RELEASE_SHARED_PACKAGES[@]}"
npm install --package-lock-only --ignore-scripts --no-audit --no-fund --loglevel=error \
  > "$LOG" 2>&1 || fail "updating package-lock.json failed."

if ! release_check_shared_packages "$TAG"; then
  fail "vendor/, package.json and package-lock.json do not match after the refresh."
fi
node -e '
  const lock = require(process.argv[1]);
  for (const name of process.argv.slice(2)) {
    const entry = lock.packages[`node_modules/${name}`];
    console.log(`${name}@${entry.version} ${entry.resolved} ${entry.integrity}`);
  }
' "$PWD/package-lock.json" "${RELEASE_SHARED_PACKAGES[@]}"
echo "Done. Run npm ci, then commit vendor/, package.json and package-lock.json."
