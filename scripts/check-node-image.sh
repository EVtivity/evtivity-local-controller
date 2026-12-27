#!/usr/bin/env bash
# The base image rule (plan 19.3, 7.10, F18; the CSMS base image rule of 2026-12-12):
#   1. the Dockerfile's Node image is pinned by digest (@sha256:<64 hex>);
#   2. its Node major equals .nvmrc, and its full version too when .nvmrc names one (CI then
#      runs the Node the image runs);
#   3. the pinned Node version is at least 14 days old, unless the nodejs.org dist index marks
#      it `security: true` (an official security release is taken at once);
#   4. the runtime of the installers (packaging/tools.json) is the same version.
# Prints one PASS or FAIL line per check; exit 1 on any failure.
#
# Usage: scripts/check-node-image.sh [Dockerfile]
# Env: NODE_DIST_INDEX (a local copy of https://nodejs.org/dist/index.json, for tests),
#      CHECK_DATE (YYYY-MM-DD, default today in UTC), NVMRC (default .nvmrc at the repo root),
#      PACKAGING_TOOLS (default packaging/tools.json).
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dockerfile="${1:-$root/docker/Dockerfile}"
nvmrc="${NVMRC:-$root/.nvmrc}"
fails=0
pass() { echo "PASS $1"; }
fail() { echo "FAIL $1"; fails=$((fails + 1)); }

# The image reference: the NODE_IMAGE build argument, else the first node FROM line.
image=$(sed -n -E 's/^ARG NODE_IMAGE=(.+)$/\1/p' "$dockerfile" | head -1)
if [ -z "$image" ]; then
  image=$(sed -n -E 's/^FROM[[:space:]]+(node:[^[:space:]]+).*$/\1/p' "$dockerfile" | head -1)
fi
if [ -z "$image" ]; then
  echo "FAIL no node image found in $dockerfile"
  exit 1
fi
# Every FROM must use the pinned image (through the argument), a pinned image, or an earlier
# stage of the same Dockerfile (FROM build AS loadtest), which is pinned where it is defined.
stages=" "
while IFS= read -r from; do
  ref=$(echo "$from" | awk '{print $2}')
  if [ "$ref" != '${NODE_IMAGE}' ] && ! [[ "$ref" =~ @sha256:[0-9a-f]{64}$ ]] &&
    [[ "$stages" != *" $ref "* ]]; then
    fail "FROM $ref is not pinned by digest"
  fi
  stage=$(echo "$from" | awk 'toupper($3) == "AS" {print $4}')
  [ -n "$stage" ] && stages="$stages$stage "
done < <(grep -E '^FROM[[:space:]]' "$dockerfile")

if [[ "$image" =~ ^node:([0-9]+)\.([0-9]+)\.([0-9]+)-[a-z0-9-]+@sha256:[0-9a-f]{64}$ ]]; then
  major="${BASH_REMATCH[1]}"
  version="${BASH_REMATCH[1]}.${BASH_REMATCH[2]}.${BASH_REMATCH[3]}"
  pass "node image $version pinned by digest"
else
  echo "FAIL node image $image is not node:X.Y.Z-<variant>@sha256:<digest>"
  exit 1
fi

want=$(tr -d '[:space:]v' < "$nvmrc")
want_major="${want%%.*}"
if [ "$major" = "$want_major" ]; then
  pass "node major $major equals .nvmrc"
else
  fail "node major $major differs from .nvmrc ($want_major)"
fi
if [[ "$want" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  if [ "$version" = "$want" ]; then
    pass "node $version equals .nvmrc"
  else
    fail "node $version differs from .nvmrc ($want)"
  fi
fi

runtime=$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).node.version' \
  "${PACKAGING_TOOLS:-$root/packaging/tools.json}")
if [ "$runtime" = "$version" ]; then
  pass "the installers bring node $version too"
else
  fail "the installers bring node $runtime: run packaging/update-node-runtime.sh $version"
fi

if [ -n "${NODE_DIST_INDEX:-}" ]; then
  index=$(cat "$NODE_DIST_INDEX")
else
  index=$(curl -fsS --max-time 30 https://nodejs.org/dist/index.json) || {
    fail "cannot read the nodejs.org dist index"
    exit 1
  }
fi
check_date="${CHECK_DATE:-$(date -u +%Y-%m-%d)}"
verdict=$(printf '%s' "$index" | VERSION="v$version" CHECK_DATE="$check_date" node -e '
  let text = "";
  process.stdin.on("data", (d) => (text += d)).on("end", () => {
    const entry = JSON.parse(text).find((e) => e.version === process.env.VERSION);
    if (!entry) return console.log("unknown");
    if (entry.security === true) return console.log(`security ${entry.date}`);
    const ageDays = (Date.parse(process.env.CHECK_DATE) - Date.parse(entry.date)) / 86400000;
    console.log(ageDays >= 14 ? `aged ${entry.date}` : `young ${entry.date}`);
  });
')
case "$verdict" in
  security*) pass "node $version is a security release (${verdict#security }), taken at once" ;;
  aged*) pass "node $version released ${verdict#aged }, at least 14 days old" ;;
  young*) fail "node $version released ${verdict#young }, younger than 14 days and not a security release" ;;
  *) fail "node $version is not in the nodejs.org dist index" ;;
esac

[ "$fails" -eq 0 ]
