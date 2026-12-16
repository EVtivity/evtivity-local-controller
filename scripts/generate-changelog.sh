#!/usr/bin/env bash
# Release notes for one tag from Conventional Commit subjects (plan 19.2, F24), in the CSMS
# order: breaking changes first, then features, then fixes, then the pinned shared package
# versions and the CSMS release the LC ships with (docs/decisions.md LCD-73). A stable tag compares against the previous stable tag, a beta against the previous
# tag (release_previous_tag).
#
# Usage: scripts/generate-changelog.sh <tag>
set -euo pipefail
dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=release-version.sh
source "$dir/release-version.sh"

tag="${1:?Usage: generate-changelog.sh <tag>}"
release_tag_is_valid "$tag" || { echo "Error: invalid tag $tag. $RELEASE_TAG_HELP" >&2; exit 1; }
previous=$(release_previous_tag "$tag")
range="${previous:+$previous..}$tag"

subjects=$(git log --format='%s' "$range" | grep -v -E '^release: ' || true)
bodies=$(git log --format='%H %B' "$range" | grep -E '^BREAKING CHANGE' || true)

section() {
  local title="$1" pattern="$2" lines
  lines=$(printf '%s\n' "$subjects" | grep -E "$pattern" | sed -E 's/ \[skip ci\]$//; s/^/- /' || true)
  if [ -n "$lines" ]; then
    printf '## %s\n\n%s\n\n' "$title" "$lines"
  fi
}

echo "# $tag"
echo ""
section "Breaking changes" '^[a-z]+(\([^)]*\))?!: '
if [ -n "$bodies" ]; then
  printf 'Breaking change notes:\n\n%s\n\n' "$bodies"
fi
section "Features" '^feat(\([^)]*\))?: '
section "Fixes" '^fix(\([^)]*\))?: '

pins=$(node -e '
  const pkg = require(process.argv[1]);
  const deps = { ...pkg.dependencies };
  const lines = Object.entries(deps).filter(([n]) => n.startsWith("@evtivity/")).map(([n, v]) => `- ${n} ${v}`);
  console.log(lines.join("\n"));
' "$(git rev-parse --show-toplevel)/package.json")
if [ -n "$pins" ]; then
  printf '## Shared packages\n\n%s\n' "$pins"
fi

printf '\n## CSMS\n\nShips with EVtivity CSMS %s and pins the shared packages published with it.\n' "$tag"
