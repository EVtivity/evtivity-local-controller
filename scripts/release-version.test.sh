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
check "stable from detached checkout to main" main release_push_branch v0.1.0 ""
check "stable from next refused" fail release_push_branch v0.1.0 next
check "stable from release branch refused" fail release_push_branch v0.1.0 v010
check "beta to next" next release_push_branch v0.2.0-beta.1 next
check "beta from detached checkout to next" next release_push_branch v0.2.0-beta.1
check "beta to main refused" fail release_push_branch v0.2.0-beta.1 main
check "beta from a v<digits> branch refused" fail release_push_branch v0.2.0-beta.1 v020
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
# shellcheck source=vendor-fixture.sh
source "$dir/vendor-fixture.sh"
in_pkgs() { (cd "$pkgs" && "$@"); }
# edit_json <file> <statement on j>: change one field of a fixture file.
edit_json() {
  (cd "$pkgs" && node -e 'const fs = require("fs"); const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); eval(process.argv[2]); fs.writeFileSync(process.argv[1], JSON.stringify(j));' "$1" "$2")
}
gate() { check "$1" "$2" in_pkgs release_check_shared_packages "$3"; }
fresh() {
  rm -f "$pkgs/package.json" "$pkgs/package-lock.json"
  vendor_fixture "$pkgs" "$@"
}
LR='j.packages["node_modules/@evtivity/load-rules"]'
fresh 0.1.54-beta.2
gate "vendored tarballs at the tag" ok v0.1.54-beta.2
gate "tarballs of another beta" fail v0.1.54-beta.3
gate "beta tarballs for the stable" fail v0.1.54
fresh 0.1.54
gate "stable tarballs at the stable" ok v0.1.54
rm -r "$pkgs/vendor"
gate "missing vendor refused" fail v0.1.54
fresh 0.1.54
rm "$pkgs/vendor/evtivity-load-rules-0.1.54.tgz"
gate "missing tarball refused" fail v0.1.54
fresh 0.1.54
cp "$pkgs/vendor/evtivity-load-rules-0.1.54.tgz" "$pkgs/vendor/evtivity-load-rules-0.1.53.tgz"
gate "stale tarball beside the current one refused" fail v0.1.54
fresh 0.1.54 0.1.53
gate "tarball carrying another version refused" fail v0.1.54
fresh 0.1.54
mv "$pkgs/vendor/evtivity-load-rules-0.1.54.tgz" "$pkgs/vendor/x"
cp "$pkgs/vendor/evtivity-ocpp-protocol-0.1.54.tgz" "$pkgs/vendor/evtivity-load-rules-0.1.54.tgz"
rm "$pkgs/vendor/x"
edit_json package-lock.json "$LR.integrity = j.packages[\"node_modules/@evtivity/ocpp-protocol\"].integrity"
gate "tarball carrying another package refused" fail v0.1.54
fresh 0.1.54
edit_json package.json 'j.dependencies["@evtivity/load-rules"] = "0.1.54"'
gate "registry pin refused" fail v0.1.54
fresh 0.1.54
edit_json package.json 'j.dependencies["@evtivity/load-rules"] = "file:vendor/evtivity-ocpp-protocol-0.1.54.tgz"'
gate "pin to another tarball refused" fail v0.1.54
fresh 0.1.54
edit_json package-lock.json "$LR.version = \"0.1.53\""
gate "lock at another version refused" fail v0.1.54
fresh 0.1.54
edit_json package-lock.json "$LR.resolved = \"https://npm.pkg.github.com/download/x.tgz\""
gate "lock from the registry refused" fail v0.1.54
fresh 0.1.54
edit_json package-lock.json "$LR.integrity = \"sha512-AAAA\""
gate "lock integrity of another tarball refused" fail v0.1.54
fresh 0.1.54
edit_json package-lock.json "delete $LR"
gate "missing lock entry refused" fail v0.1.54
fresh 0.1.54
gate "invalid tag refused" fail v0.1.54-alpha.1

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
