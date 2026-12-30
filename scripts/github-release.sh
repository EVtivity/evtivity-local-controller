#!/usr/bin/env bash
# Makes the GitHub release of a tag, or completes the one an earlier run of the workflow made: its
# notes are written again and its files replaced.
#
# Usage: github-release.sh <tag> <notes file> <prerelease: true|false> <file>...
set -euo pipefail
[ $# -ge 4 ] || { sed -n '2,5p' "$0"; exit 2; }
tag=$1 notes=$2 prerelease=$3
shift 3
flags=(--title "$tag" --notes-file "$notes" --verify-tag)
if [ "$prerelease" = true ]; then flags+=(--prerelease --latest=false); fi
if gh release view "$tag" > /dev/null 2>&1; then
  gh release upload "$tag" --clobber "$@"
  # A run that stopped in the middle leaves a draft.
  gh release edit "$tag" "${flags[@]}" --draft=false
else
  gh release create "$tag" "${flags[@]}" "$@"
fi
