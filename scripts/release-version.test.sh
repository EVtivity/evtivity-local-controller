#!/usr/bin/env bash
# Tests for scripts/release-version.sh. Prints one line per failure and a summary.
set -uo pipefail
dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=release-version.sh
source "$dir/release-version.sh"

fails=0
check() {
  local name="$1" expected="$2"
  shift 2
  local actual
  actual=$("$@" 2>/dev/null)
  local status=$?
  if [ "$expected" = ok ] || [ "$expected" = fail ]; then
    if { [ "$expected" = ok ] && [ $status -ne 0 ]; } || { [ "$expected" = fail ] && [ $status -eq 0 ]; }; then
      echo "FAIL $name: expected $expected, exit $status"
      fails=$((fails + 1))
    fi
  elif [ "$actual" != "$expected" ]; then
    echo "FAIL $name: expected '$expected', got '$actual'"
    fails=$((fails + 1))
  fi
}

for tag in v0.1.0 v1.2.3 v0.1.0-beta.1 v10.20.30-beta.12; do
  check "valid $tag" ok release_tag_is_valid "$tag"
done
for tag in 0.1.0 v0.1 v01.1.0 v0.1.0-beta v0.1.0-beta.0 v0.1.0-alpha.1 v0.1.0-rc.1 v0.1.0+build v0.1.0-beta.01; do
  check "invalid $tag" fail release_tag_is_valid "$tag"
done
check "channel stable" stable release_tag_channel v0.1.0
check "channel beta" beta release_tag_channel v0.1.0-beta.2
check "base version" 0.2.0 release_base_version v0.2.0-beta.3
check "stable newer than its beta" ok release_is_newer v0.1.0 v0.1.0-beta.9
check "beta older than its stable" fail release_is_newer v0.1.0-beta.9 v0.1.0
check "beta 10 newer than beta 9" ok release_is_newer v0.1.0-beta.10 v0.1.0-beta.9
check "next patch beta newer than stable" ok release_is_newer v0.1.1-beta.1 v0.1.0
check "minor beats patch" ok release_is_newer v0.2.0 v0.1.99
check "equal is not newer" fail release_is_newer v0.1.0 v0.1.0
check "stable to main" main release_push_branch v0.1.0
check "stable from release branch refused" fail release_push_branch v0.1.0 v010
check "beta to release branch" v020 release_push_branch v0.2.0-beta.1 v020
check "beta to main refused" fail release_push_branch v0.2.0-beta.1 main
check "beta without branch refused" fail release_push_branch v0.2.0-beta.1
check "beta to other branch refused" fail release_push_branch v0.2.0-beta.1 feature

# Tag ordering helpers, in a throwaway repository.
repo=$(mktemp -d)
trap 'rm -rf "$repo"' EXIT
(
  cd "$repo" || exit 1
  git init -q
  git -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m init
  for tag in v0.1.0-beta.1 v0.1.0-beta.2 v0.1.0 v0.1.1-beta.1 v0.1.1-beta.10 v0.1.1-beta.9 v9.9.9-rc.1; do
    git tag "$tag"
  done
  fails=0
  check "latest stable" v0.1.0 release_latest_stable_tag
  check "latest tag" v0.1.1-beta.10 release_latest_tag
  check "previous of beta.10" v0.1.1-beta.9 release_previous_tag v0.1.1-beta.10
  check "previous of first beta" v0.1.0 release_previous_tag v0.1.1-beta.1
  check "previous of first stable" "" release_previous_tag v0.1.0
  exit "$fails"
)
fails=$((fails + $?))

if [ "$fails" -ne 0 ]; then
  echo "release-version tests: $fails failed"
  exit 1
fi
echo "release-version tests: all passed"
