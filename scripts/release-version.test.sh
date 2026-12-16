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

# Shared packages and the CSMS release, in throwaway folders.
pkgs=$(mktemp -d)
csms=$(mktemp -d)
trap 'rm -rf "$repo" "$pkgs" "$csms"' EXIT
manifest() {
  local spec="$1" locked="$2" resolved="$3"
  printf '{"dependencies":{"@evtivity/ocpp-protocol":"%s","@evtivity/load-rules":"%s"}}\n' "$spec" "$spec" > "$pkgs/package.json"
  printf '{"packages":{"node_modules/@evtivity/ocpp-protocol":{"version":"%s","resolved":"%s"},"node_modules/@evtivity/load-rules":{"version":"%s","resolved":"%s"}}}\n' \
    "$locked" "$resolved" "$locked" "$resolved" > "$pkgs/package-lock.json"
}
in_pkgs() { (cd "$pkgs" && "$@"); }
registry=https://npm.pkg.github.com/download/x.tgz
manifest 0.1.54-beta.2 0.1.54-beta.2 "$registry"
check "published pins at the tag" ok in_pkgs release_check_shared_packages v0.1.54-beta.2
check "pins of another beta" fail in_pkgs release_check_shared_packages v0.1.54-beta.3
check "beta pins for the stable" fail in_pkgs release_check_shared_packages v0.1.54
manifest 0.1.54 0.1.54 "$registry"
check "stable pins at the stable" ok in_pkgs release_check_shared_packages v0.1.54
manifest '^0.1.54' 0.1.54 "$registry"
check "range pin refused" fail in_pkgs release_check_shared_packages v0.1.54
manifest 0.1.54 0.1.53 "$registry"
check "lock at another version refused" fail in_pkgs release_check_shared_packages v0.1.54
manifest file:vendor/x.tgz 0.1.54 file:vendor/x.tgz
check "vendored tarball refused" fail in_pkgs release_check_shared_packages v0.1.54
manifest 0.1.54 0.1.54 "$registry"
mkdir "$pkgs/vendor"
check "vendor folder refused" fail in_pkgs release_check_shared_packages v0.1.54
rmdir "$pkgs/vendor"
mkdir "$pkgs/docker"
printf 'COPY vendor ./vendor\n' > "$pkgs/docker/Dockerfile"
check "vendor COPY refused" fail in_pkgs release_check_shared_packages v0.1.54
rm -r "$pkgs/docker"
check "invalid tag refused" fail in_pkgs release_check_shared_packages v0.1.54-alpha.1

git -C "$csms" init -q
git -C "$csms" -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m init
git -C "$csms" tag v0.1.54-beta.1
git -C "$csms" -c user.name=t -c user.email=t@example.invalid tag -a -m v0.1.54 v0.1.54
head_commit=$(git -C "$csms" rev-parse HEAD)
check "csms lightweight tag" "$head_commit" env EVTIVITY_CSMS_REPO="$csms" bash "$dir/release-version.sh" release_csms_tag_commit v0.1.54-beta.1
check "csms annotated tag" "$head_commit" env EVTIVITY_CSMS_REPO="$csms" bash "$dir/release-version.sh" release_csms_tag_commit v0.1.54
check "csms missing tag" fail env EVTIVITY_CSMS_REPO="$csms" bash "$dir/release-version.sh" release_csms_tag_commit v0.1.55-beta.1

if [ "$fails" -ne 0 ]; then
  echo "release-version tests: $fails failed"
  exit 1
fi
echo "release-version tests: all passed"
