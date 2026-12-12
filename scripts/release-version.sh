#!/usr/bin/env bash
# Release tag helpers shared by scripts/release.sh and .github/workflows/tag.yml.
#
# Source this file; it defines functions only. Modelled on the EVtivity mobile app's
# scripts/release-version.sh, with the alpha channel removed (owner decision 2026-11-24, "No
# alpha. Beta only") and no store build numbers. The LC has its own version line, starting at
# v0.1.0, independent of the CSMS (plan 19.2, F21, F22).
#
# Grammar: `v` plus a semver 2.0.0 version in one of two channels: stable `v0.1.0` and beta
# `v0.1.0-beta.1` (the number is required and starts at 1). No other prerelease label (alpha,
# rc, nightly, preview) and no build metadata (`+...`).
#
# Usage from a shell: bash scripts/release-version.sh <function> [args...]

RELEASE_NUM='(0|[1-9][0-9]*)'
RELEASE_STABLE_RE="^v${RELEASE_NUM}\\.${RELEASE_NUM}\\.${RELEASE_NUM}\$"
RELEASE_TAG_RE="^v${RELEASE_NUM}\\.${RELEASE_NUM}\\.${RELEASE_NUM}(-beta\\.([1-9][0-9]*))?\$"

RELEASE_TAG_HELP='Use v1.2.3 (stable) or v1.2.3-beta.N with N >= 1. Beta is the only prerelease channel (no alpha, rc, nightly or preview, no +build metadata).'

# release_tag_is_valid <tag>: exit 0 when the tag is a stable or beta tag.
release_tag_is_valid() {
  [[ "${1:-}" =~ $RELEASE_TAG_RE ]]
}

# release_tag_is_prerelease <tag>: exit 0 when the tag is a valid beta tag.
release_tag_is_prerelease() {
  release_tag_is_valid "${1:-}" && ! [[ "$1" =~ $RELEASE_STABLE_RE ]]
}

# release_tag_channel <tag>: print `stable` or `beta`. Exit 1 for an invalid tag.
release_tag_channel() {
  release_tag_is_valid "${1:-}" || return 1
  if release_tag_is_prerelease "$1"; then echo beta; else echo stable; fi
}

# release_base_version <tag>: print the X.Y.Z part of the tag. Exit 1 for an invalid tag.
release_base_version() {
  local version
  release_tag_is_valid "${1:-}" || return 1
  version="${1#v}"
  echo "${version%%-*}"
}

# release_sort_key <tag>: print a key that sorts tags in semver precedence with `sort -n`
# field by field: major minor patch ordinal, where a beta N has ordinal N and stable has
# 999999 (newer than every beta of the same X.Y.Z). Exit 1 for an invalid tag.
release_sort_key() {
  local base major minor patch ordinal
  release_tag_is_valid "${1:-}" || return 1
  base=$(release_base_version "$1")
  major="${base%%.*}"
  minor="${base#*.}"
  minor="${minor%%.*}"
  patch="${base##*.}"
  if release_tag_is_prerelease "$1"; then
    ordinal="${1##*.}"
  else
    ordinal=999999
  fi
  echo "$major $minor $patch $ordinal"
}

# release_is_newer <tag> <than>: exit 0 when <tag> has higher semver precedence than <than>.
release_is_newer() {
  local a b i
  a=($(release_sort_key "${1:-}")) || return 1
  b=($(release_sort_key "${2:-}")) || return 1
  [ "${#a[@]}" -eq 4 ] && [ "${#b[@]}" -eq 4 ] || return 1
  for i in 0 1 2 3; do
    if [ "${a[$i]}" -gt "${b[$i]}" ]; then return 0; fi
    if [ "${a[$i]}" -lt "${b[$i]}" ]; then return 1; fi
  done
  return 1
}

# release_latest_stable_tag: print the highest stable tag in the repo, or nothing.
release_latest_stable_tag() {
  git tag -l 'v*' --sort=-v:refname | grep -E "$RELEASE_STABLE_RE" | sed -n '1p' || true
}

# release_latest_tag: print the highest valid tag of any channel in semver order, or nothing.
# versionsort.suffix=- sorts v0.1.0-beta.1 before v0.1.0.
release_latest_tag() {
  git -c versionsort.suffix=- tag -l 'v*' --sort=-v:refname | grep -E "$RELEASE_TAG_RE" | sed -n '1p' || true
}

# release_previous_tag <tag>: print the tag the changelog for <tag> starts from, or nothing
# for the first tag. A stable tag compares against the previous stable tag; a beta against the
# previous tag of any kind (the CSMS rule, plan 19.2). <tag> must exist in the repo.
release_previous_tag() {
  local tag="${1:?release_previous_tag needs a tag}" tags
  tags=$(git -c versionsort.suffix=- tag -l 'v*' --sort=v:refname | grep -E "$RELEASE_TAG_RE" || true)
  if ! release_tag_is_prerelease "$tag"; then
    tags=$(printf '%s\n' "$tags" | grep -E "$RELEASE_STABLE_RE" || true)
  fi
  printf '%s\n' "$tags" | awk -v cur="$tag" '
    $0 == cur { found = 1; exit }
    { prev = $0 }
    END { if (found) print prev }
  '
}

# release_push_branch <tag> [<branch>]: print the branch a release of <tag> pushes to. Stable
# goes to main; a beta goes to its `v<digits>` release branch and never to main (F23).
release_push_branch() {
  local tag="${1:?release_push_branch needs a tag}" branch="${2:-}"
  if ! release_tag_is_valid "$tag"; then
    echo "Error: invalid version $tag. $RELEASE_TAG_HELP" >&2
    return 1
  fi
  if release_tag_is_prerelease "$tag"; then
    if [ -z "$branch" ]; then
      echo "Error: a beta is pushed to its release branch. Check out the branch or pass --branch <release branch>." >&2
      return 1
    fi
    if ! [[ "$branch" =~ ^v[0-9]+$ ]]; then
      echo "Error: a beta is cut from a v<digits> release branch, not $branch." >&2
      return 1
    fi
    printf '%s\n' "$branch"
  else
    if [ -n "$branch" ] && [ "$branch" != main ]; then
      echo "Error: a stable release is cut from main, not $branch. Merge $branch into main first." >&2
      return 1
    fi
    printf '%s\n' main
  fi
}

# release_set_version <tag>: write the tag's version into package.json and the root entries of
# package-lock.json. Run from the repo root.
release_set_version() {
  local tag="${1:?release_set_version needs a tag}"
  release_tag_is_valid "$tag" || return 1
  RELEASE_VERSION="${tag#v}" node -e '
    const fs = require("fs");
    const version = process.env.RELEASE_VERSION;
    const edit = (file, change) => {
      const json = JSON.parse(fs.readFileSync(file, "utf8"));
      change(json);
      fs.writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
    };
    edit("package.json", (pkg) => { pkg.version = version; });
    edit("package-lock.json", (lock) => {
      lock.version = version;
      if (lock.packages && lock.packages[""]) lock.packages[""].version = version;
    });
  '
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  set -euo pipefail
  fn="${1:?Usage: release-version.sh <function> [args...]}"
  shift
  case "$fn" in
    release_tag_is_valid | release_tag_is_prerelease | release_tag_channel | \
      release_base_version | release_sort_key | release_is_newer | release_latest_stable_tag | \
      release_latest_tag | release_previous_tag | release_push_branch) "$fn" "$@" ;;
    *)
      echo "Unknown function: $fn" >&2
      exit 1
      ;;
  esac
fi
