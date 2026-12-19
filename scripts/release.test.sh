#!/usr/bin/env bash
# Tests for scripts/release.sh (LCD-73, LCD-75). Runs a copy of the release scripts in a
# throwaway repository with a local bare origin, a local stand-in for the public CSMS repository
# (EVTIVITY_CSMS_REPO) and a stub npm on PATH, so no check, network or registry runs. Prints one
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

# Stub npm: records each call and fails `npm test` when STUB_NPM_FAIL is set.
mkdir -p "$TMP/bin"
cat > "$TMP/bin/npm" << 'EOF'
#!/usr/bin/env bash
echo "npm $*" >> "$STUB_NPM_LOG"
if [ -n "${STUB_NPM_FAIL:-}" ] && [ "${2:-}" = "${STUB_NPM_FAIL}" ]; then exit 1; fi
exit 0
EOF
chmod +x "$TMP/bin/npm"
export PATH="$TMP/bin:$PATH" STUB_NPM_LOG="$TMP/npm.log"

# Stand-in for the public CSMS repository with the released tags.
CSMS="$TMP/csms"
git init -q -b main "$CSMS"
git -C "$CSMS" commit -q --allow-empty -m init
git -C "$CSMS" tag v0.1.54-beta.1
git -C "$CSMS" tag -a -m v0.1.54 v0.1.54
export EVTIVITY_CSMS_REPO="$CSMS"

# shellcheck source=vendor-fixture.sh
source "$dir/vendor-fixture.sh"

# write_manifest <dir> <package version>: package.json and package-lock.json without the shared
# packages, which vendor_fixture adds.
write_manifest() {
  local repo="$1" version="$2"
  cat > "$repo/package.json" << EOF
{
  "name": "evtivity-local-controller",
  "version": "$version"
}
EOF
  cat > "$repo/package-lock.json" << EOF
{
  "name": "evtivity-local-controller",
  "version": "$version",
  "lockfileVersion": 3,
  "packages": {
    "": { "name": "evtivity-local-controller", "version": "$version" }
  }
}
EOF
}

# new_repo <name> <shared version>: a repository on main with a bare origin and the shared
# packages of <shared version> in vendor/.
new_repo() {
  local repo="$TMP/$1" shared="$2"
  git init -q --bare -b main "$TMP/$1.git"
  git init -q -b main "$repo"
  git -C "$repo" remote add origin "$TMP/$1.git"
  mkdir -p "$repo/scripts" "$repo/docker"
  cp "$dir/release.sh" "$dir/release-version.sh" "$repo/scripts/"
  printf 'FROM scratch\nCOPY package.json ./\nCOPY vendor ./vendor\n' > "$repo/docker/Dockerfile"
  write_manifest "$repo" 0.0.0
  vendor_fixture "$repo" "$shared"
  git -C "$repo" add -A
  git -C "$repo" commit -q -m 'build: scaffold'
  git -C "$repo" push -q origin main
  echo "$repo"
}

run() {
  local repo="$1"
  shift
  (cd "$repo" && bash scripts/release.sh "$@" 2>&1)
}

# Grammar and branch rules.
repo=$(new_repo grammar 0.1.54-beta.1)
for tag in v0.1.54-alpha.1 v0.1.54-rc.1 v0.1.54-beta v0.1.54-nightly.1 v0.1.54+1; do
  out=$(run "$repo" "$tag")
  expect "refuses $tag" 1 "$?"
done
out=$(run "$repo" v0.1.54-beta.1)
expect "beta from main refused" 1 "$?"
expect_output "beta from main message" "a beta is cut from next, not main" "$out"
git -C "$repo" checkout -q -b v0154
out=$(run "$repo" v0.1.54-beta.1)
expect "beta from a v<digits> branch refused" 1 "$?"
expect_output "beta from a v<digits> branch message" "a beta is cut from next, not v0154" "$out"
git -C "$repo" checkout -q -b next
out=$(run "$repo" v0.1.54)
expect "stable from next refused" 1 "$?"
expect_output "stable from next message" "cut from main, not next" "$out"
echo dirty > "$repo/dirty.txt"
out=$(run "$repo" v0.1.54-beta.1)
expect "dirty tree refused" 1 "$?"
expect_output "dirty tree message" "uncommitted changes" "$out"
rm "$repo/dirty.txt"

# Shared packages (LCD-75): vendor/ at another version, or a lock file that does not match it.
repo=$(new_repo stale 0.1.54-beta.1)
git -C "$repo" checkout -q -b next
: > "$STUB_NPM_LOG"
out=$(run "$repo" v0.1.54-beta.2 --push)
expect "vendor of another beta refused" 1 "$?"
expect_output "stale tarball named" "vendor/evtivity-load-rules-0.1.54-beta.1.tgz is not a shared package tarball of 0.1.54-beta.2" "$out"
expect_output "pin named" "expected file:vendor/evtivity-load-rules-0.1.54-beta.2.tgz" "$out"
expect_output "refresh named" "Run scripts/refresh-vendor.sh v0.1.54-beta.2" "$out"
expect "no check ran for stale packages" "" "$(cat "$STUB_NPM_LOG")"
expect "version untouched after a refusal" 0.0.0 "$(node -p 'require(process.argv[1]).version' "$repo/package.json")"
expect "nothing pushed after a refusal" "" "$(git -C "$TMP/stale.git" tag -l)"

repo=$(new_repo relocked 0.1.54-beta.1)
git -C "$repo" checkout -q -b next
node -e '
  const fs = require("fs");
  const file = process.argv[1];
  const lock = JSON.parse(fs.readFileSync(file, "utf8"));
  lock.packages["node_modules/@evtivity/ocpp-protocol"].integrity = "sha512-AAAA";
  fs.writeFileSync(file, JSON.stringify(lock, null, 2) + "\n");
' "$repo/package-lock.json"
git -C "$repo" commit -q -am 'build: lock of other tarballs'
out=$(run "$repo" v0.1.54-beta.1)
expect "lock not matching vendor refused" 1 "$?"
expect_output "lock mismatch named" "with the integrity of vendor/evtivity-ocpp-protocol-0.1.54-beta.1.tgz" "$out"

# The CSMS release must exist.
repo=$(new_repo nocsms 0.1.55-beta.1)
git -C "$repo" checkout -q -b next
out=$(run "$repo" v0.1.55-beta.1)
expect "missing CSMS release refused" 1 "$?"
expect_output "missing CSMS release message" "does not exist in $CSMS" "$out"

# A failing check restores the bumped files.
repo=$(new_repo failing 0.1.54-beta.1)
git -C "$repo" checkout -q -b next
out=$(STUB_NPM_FAIL=lint run "$repo" v0.1.54-beta.1)
expect "failing check stops the release" 1 "$?"
expect_output "failing check named" "Lint failed" "$out"
expect "package.json restored" 0.0.0 "$(node -p 'require(process.argv[1]).version' "$repo/package.json")"
expect "tree clean after a failed check" "" "$(git -C "$repo" status --porcelain)"
expect "no tag after a failed check" "" "$(git -C "$repo" tag -l)"

# A beta without --push: bump, checks, commit and tag, nothing pushed.
repo=$(new_repo beta 0.1.54-beta.1)
git -C "$repo" checkout -q -b next
: > "$STUB_NPM_LOG"
out=$(run "$repo" v0.1.54-beta.1)
expect "beta release" 0 "$?"
expect "beta commit subject" "release: prepare 0.1.54" "$(git -C "$repo" log -1 --format=%s)"
expect "beta tag on the commit" "$(git -C "$repo" rev-parse HEAD)" "$(git -C "$repo" rev-list -n 1 v0.1.54-beta.1)"
expect "beta package.json version" 0.1.54-beta.1 "$(node -p 'require(process.argv[1]).version' "$repo/package.json")"
expect "beta lock versions" "0.1.54-beta.1 0.1.54-beta.1" \
  "$(node -p 'const l = require(process.argv[1]); l.version + " " + l.packages[""].version' "$repo/package-lock.json")"
expect "checks ran" "npm run typecheck|npm run lint|npm run format:check|npm test|npm run test:scripts|npm run check:node-image" \
  "$(paste -sd '|' "$STUB_NPM_LOG")"
expect_output "CSMS commit printed" "CSMS:    v0.1.54-beta.1 is commit $(git -C "$CSMS" rev-parse HEAD)" "$out"
expect "nothing pushed without --push" "" "$(git -C "$TMP/beta.git" tag -l)"
out=$(run "$repo" v0.1.54-beta.1)
expect "existing tag refused" 1 "$?"

# A beta with --push: next and the tag in one push.
repo=$(new_repo betapush 0.1.54-beta.1)
git -C "$repo" checkout -q -b next
out=$(run "$repo" v0.1.54-beta.1 --push)
expect "beta push" 0 "$?"
expect "next pushed" "$(git -C "$repo" rev-parse HEAD)" "$(git -C "$TMP/betapush.git" rev-parse next)"
expect "beta tag pushed" "$(git -C "$repo" rev-parse HEAD)" "$(git -C "$TMP/betapush.git" rev-parse v0.1.54-beta.1)"
expect "main untouched by a beta" "$(git -C "$repo" rev-parse HEAD~1)" "$(git -C "$TMP/betapush.git" rev-parse main)"

# A stable from main with --push, after its beta: not newer is refused, the stable goes through,
# and next follows main.
repo=$(new_repo stable 0.1.54)
git -C "$repo" push -q origin main:next
git -C "$repo" tag v0.1.54-beta.1
git -C "$repo" push -q origin v0.1.54-beta.1
out=$(run "$repo" v0.1.53)
expect "older than the latest tag refused" 1 "$?"
out=$(run "$repo" v0.1.54 --push)
expect "stable push" 0 "$?"
expect "stable commit subject" "release: version 0.1.54" "$(git -C "$repo" log -1 --format=%s)"
expect "main pushed" "$(git -C "$repo" rev-parse HEAD)" "$(git -C "$TMP/stable.git" rev-parse main)"
expect "stable tag pushed" "$(git -C "$repo" rev-parse HEAD)" "$(git -C "$TMP/stable.git" rev-parse v0.1.54)"
expect "next follows main" "$(git -C "$repo" rev-parse HEAD)" "$(git -C "$TMP/stable.git" rev-parse next)"
expect_output "next fast-forward reported" "next fast-forwarded to main" "$out"

# A stable needs next.
repo=$(new_repo nonext 0.1.54)
out=$(run "$repo" v0.1.54)
expect "stable without next refused" 1 "$?"
expect_output "stable without next message" "there is no next branch" "$out"

# A stable on main behind next fast-forwards main to next first.
repo=$(new_repo behind 0.1.54)
git -C "$repo" checkout -q -b next
git -C "$repo" commit -q --allow-empty -m 'feat: beta work'
git -C "$repo" push -q origin next
git -C "$repo" checkout -q main
out=$(run "$repo" v0.1.54 --push)
expect "stable behind next" 0 "$?"
expect_output "main fast-forward reported" "main fast-forwarded to next" "$out"
expect "stable carries the next work" "feat: beta work" "$(git -C "$TMP/behind.git" log -1 --format=%s main~1)"
expect "next follows main after the fast-forward" "$(git -C "$TMP/behind.git" rev-parse main)" "$(git -C "$TMP/behind.git" rev-parse next)"

# A failing check after the fast-forward moves main back.
repo=$(new_repo behindfail 0.1.54)
git -C "$repo" checkout -q -b next
git -C "$repo" commit -q --allow-empty -m 'feat: beta work'
git -C "$repo" push -q origin next
git -C "$repo" checkout -q main
start=$(git -C "$repo" rev-parse HEAD)
out=$(STUB_NPM_FAIL=lint run "$repo" v0.1.54)
expect "failing stable check stops" 1 "$?"
expect "main moved back after a failed check" "$start" "$(git -C "$repo" rev-parse HEAD)"
expect "tree clean after a failed stable" "" "$(git -C "$repo" status --porcelain)"

# A stable on main with commits next lacks is refused and main stays.
repo=$(new_repo diverged 0.1.54)
git -C "$repo" checkout -q -b next
git -C "$repo" commit -q --allow-empty -m 'feat: beta work'
git -C "$repo" push -q origin next
git -C "$repo" checkout -q main
git -C "$repo" commit -q --allow-empty -m 'fix: main work'
git -C "$repo" push -q origin main
start=$(git -C "$repo" rev-parse HEAD)
out=$(run "$repo" v0.1.54)
expect "stable with main ahead of next refused" 1 "$?"
expect_output "diverged message" "main has commits next lacks" "$out"
expect "main untouched after the refusal" "$start" "$(git -C "$repo" rev-parse HEAD)"

# release_next_follow_main: a next with its own commit gets main through a merge commit; a
# conflict pushes nothing; a next that holds main is left alone.
follow() { (cd "$1" && bash scripts/release-version.sh release_next_follow_main 2>&1); }
repo=$(new_repo follow 0.1.54)
git -C "$repo" checkout -q -b next
echo beta > "$repo/beta.txt"
git -C "$repo" add beta.txt
git -C "$repo" commit -q -m 'feat: beta work'
git -C "$repo" push -q origin next
git -C "$repo" checkout -q main
echo fix > "$repo/fix.txt"
git -C "$repo" add fix.txt
git -C "$repo" commit -q -m 'fix: main work'
git -C "$repo" push -q origin main
out=$(follow "$repo")
expect "follow merge" 0 "$?"
expect_output "follow merge reported" "merged main" "$out"
expect "follow merge subject" "chore(release): merge main into next" "$(git -C "$TMP/follow.git" log -1 --format=%s next)"
expect "follow merge parents" "$(git -C "$TMP/follow.git" rev-parse next~0^1) $(git -C "$TMP/follow.git" rev-parse main)" \
  "$(git -C "$TMP/follow.git" log -1 --format=%P next)"
expect "follow merge keeps both changes" "beta.txt fix.txt" \
  "$(git -C "$TMP/follow.git" ls-tree --name-only next -- beta.txt fix.txt | paste -sd ' ' -)"
out=$(follow "$repo")
expect "follow when next holds main" 0 "$?"
expect_output "follow when next holds main reported" "next already holds main" "$out"
repo=$(new_repo conflict 0.1.54)
git -C "$repo" checkout -q -b next
echo beta > "$repo/same.txt"
git -C "$repo" add same.txt
git -C "$repo" commit -q -m 'feat: beta work'
git -C "$repo" push -q origin next
before=$(git -C "$repo" rev-parse next)
git -C "$repo" checkout -q main
echo fix > "$repo/same.txt"
git -C "$repo" add same.txt
git -C "$repo" commit -q -m 'fix: main work'
git -C "$repo" push -q origin main
out=$(follow "$repo")
expect "follow conflict" 1 "$?"
expect_output "follow conflict names the file" "(same.txt)" "$out"
expect "follow conflict pushed nothing" "$before" "$(git -C "$TMP/conflict.git" rev-parse next)"

if [ "$fails" -ne 0 ]; then
  echo "release tests: $fails failed"
  exit 1
fi
echo "release tests: all passed"
