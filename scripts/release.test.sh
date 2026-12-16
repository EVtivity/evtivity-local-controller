#!/usr/bin/env bash
# Tests for scripts/release.sh (docs/decisions.md LCD-73). Runs a copy of the release scripts in a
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

# write_manifest <dir> <package version> <shared version> <resolved prefix>
write_manifest() {
  local repo="$1" version="$2" shared="$3" resolved="$4"
  cat > "$repo/package.json" << EOF
{
  "name": "evtivity-local-controller",
  "version": "$version",
  "dependencies": {
    "@evtivity/load-rules": "$shared",
    "@evtivity/ocpp-protocol": "$shared"
  }
}
EOF
  cat > "$repo/package-lock.json" << EOF
{
  "name": "evtivity-local-controller",
  "version": "$version",
  "lockfileVersion": 3,
  "packages": {
    "": { "name": "evtivity-local-controller", "version": "$version" },
    "node_modules/@evtivity/load-rules": { "version": "${shared#file:vendor/}", "resolved": "${resolved}load-rules" },
    "node_modules/@evtivity/ocpp-protocol": { "version": "${shared#file:vendor/}", "resolved": "${resolved}ocpp-protocol" }
  }
}
EOF
}

# new_repo <name> <shared version> [vendor]: a repository on main with a bare origin.
new_repo() {
  local repo="$TMP/$1" shared="$2" vendor="${3:-}"
  git init -q --bare -b main "$TMP/$1.git"
  git init -q -b main "$repo"
  git -C "$repo" remote add origin "$TMP/$1.git"
  mkdir -p "$repo/scripts" "$repo/docker"
  cp "$dir/release.sh" "$dir/release-version.sh" "$repo/scripts/"
  printf 'FROM scratch\nCOPY package.json ./\n' > "$repo/docker/Dockerfile"
  if [ "$vendor" = vendor ]; then
    mkdir -p "$repo/vendor"
    touch "$repo/vendor/evtivity-load-rules.tgz"
    printf 'COPY vendor ./vendor\n' >> "$repo/docker/Dockerfile"
    write_manifest "$repo" 0.0.0 "file:vendor/$shared" "file:vendor/"
  else
    write_manifest "$repo" 0.0.0 "$shared" "https://npm.pkg.github.com/download/@evtivity/"
  fi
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
expect_output "beta from main message" "release branch" "$out"
git -C "$repo" checkout -q -b v0154
out=$(run "$repo" v0.1.54)
expect "stable from a release branch refused" 1 "$?"
expect_output "stable from a release branch message" "cut from main" "$out"
echo dirty > "$repo/dirty.txt"
out=$(run "$repo" v0.1.54-beta.1)
expect "dirty tree refused" 1 "$?"
expect_output "dirty tree message" "uncommitted changes" "$out"
rm "$repo/dirty.txt"

# Shared packages (LCD-01): vendored or pinned at another version.
repo=$(new_repo vendored 0.1.54-beta.1 vendor)
git -C "$repo" checkout -q -b v0154
: > "$STUB_NPM_LOG"
out=$(run "$repo" v0.1.54-beta.1)
expect "vendored packages refused" 1 "$?"
expect_output "vendor folder named" "vendor/ still exists" "$out"
expect_output "vendor COPY named" "docker/Dockerfile still copies vendor/" "$out"
expect_output "file pin named" "pinned to file:vendor/0.1.54-beta.1" "$out"
expect "no check ran for vendored packages" "" "$(cat "$STUB_NPM_LOG")"
expect "version untouched after a refusal" 0.0.0 "$(node -p 'require(process.argv[1]).version' "$repo/package.json")"

repo=$(new_repo mismatch 0.1.54-beta.1)
git -C "$repo" checkout -q -b v0154
out=$(run "$repo" v0.1.54-beta.2 --push)
expect "pins of another beta refused" 1 "$?"
expect_output "mismatch message" "expected exactly 0.1.54-beta.2" "$out"

# The CSMS release must exist.
repo=$(new_repo nocsms 0.1.55-beta.1)
git -C "$repo" checkout -q -b v0155
out=$(run "$repo" v0.1.55-beta.1)
expect "missing CSMS release refused" 1 "$?"
expect_output "missing CSMS release message" "does not exist in $CSMS" "$out"

# A failing check restores the bumped files.
repo=$(new_repo failing 0.1.54-beta.1)
git -C "$repo" checkout -q -b v0154
out=$(STUB_NPM_FAIL=lint run "$repo" v0.1.54-beta.1)
expect "failing check stops the release" 1 "$?"
expect_output "failing check named" "Lint failed" "$out"
expect "package.json restored" 0.0.0 "$(node -p 'require(process.argv[1]).version' "$repo/package.json")"
expect "tree clean after a failed check" "" "$(git -C "$repo" status --porcelain)"
expect "no tag after a failed check" "" "$(git -C "$repo" tag -l)"

# A beta without --push: bump, checks, commit and tag, nothing pushed.
repo=$(new_repo beta 0.1.54-beta.1)
git -C "$repo" checkout -q -b v0154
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

# A beta with --push: the release branch and the tag in one push.
repo=$(new_repo betapush 0.1.54-beta.1)
git -C "$repo" checkout -q -b v0154
out=$(run "$repo" v0.1.54-beta.1 --push)
expect "beta push" 0 "$?"
expect "release branch pushed" "$(git -C "$repo" rev-parse HEAD)" "$(git -C "$TMP/betapush.git" rev-parse v0154)"
expect "beta tag pushed" "$(git -C "$repo" rev-parse HEAD)" "$(git -C "$TMP/betapush.git" rev-parse v0.1.54-beta.1)"
expect "main untouched by a beta" "$(git -C "$repo" rev-parse HEAD~1)" "$(git -C "$TMP/betapush.git" rev-parse main)"

# A stable from main with --push, after its beta: not newer is refused, the stable goes through.
repo=$(new_repo stable 0.1.54)
git -C "$repo" tag v0.1.54-beta.1
git -C "$repo" push -q origin v0.1.54-beta.1
out=$(run "$repo" v0.1.53)
expect "older than the latest tag refused" 1 "$?"
out=$(run "$repo" v0.1.54 --push)
expect "stable push" 0 "$?"
expect "stable commit subject" "release: version 0.1.54" "$(git -C "$repo" log -1 --format=%s)"
expect "main pushed" "$(git -C "$repo" rev-parse HEAD)" "$(git -C "$TMP/stable.git" rev-parse main)"
expect "stable tag pushed" "$(git -C "$repo" rev-parse HEAD)" "$(git -C "$TMP/stable.git" rev-parse v0.1.54)"

if [ "$fails" -ne 0 ]; then
  echo "release tests: $fails failed"
  exit 1
fi
echo "release tests: all passed"
