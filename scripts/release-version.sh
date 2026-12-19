#!/usr/bin/env bash
# Release tag helpers shared by scripts/release.sh and .github/workflows/release.yml.
#
# Source this file; it defines functions only. Modelled on the EVtivity mobile app's
# scripts/release-version.sh, with the alpha channel removed (owner decision 2026-11-24, "No
# alpha. Beta only") and no store build numbers. The LC releases under the tag of the CSMS
# release it ships with (owner decision 2026-12-15, LCD-73): LC v0.1.54-beta.2
# ships with CSMS v0.1.54-beta.2 and bundles the shared packages built from that CSMS release in vendor/.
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
  local a b i keys
  keys=$(release_sort_key "${1:-}") || return 1
  read -ra a <<< "$keys"
  keys=$(release_sort_key "${2:-}") || return 1
  read -ra b <<< "$keys"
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

# Branches (owner decision 2026-12-18, like the public CSMS): `main` holds stable releases, the
# long-lived `next` branch every beta. A stable release is cut from `main` holding `next` (or
# fast-forwarded to it), and `next` then follows `main`, so `next` is never behind `main`.
RELEASE_NEXT_BRANCH=next

# release_push_branch <tag> [<branch>]: print the branch a release of <tag> pushes to. Stable
# goes to main; a beta goes to next and never to main (F23). An empty <branch> (a detached
# checkout) takes the channel's branch.
release_push_branch() {
  local tag="${1:?release_push_branch needs a tag}" branch="${2:-}"
  if ! release_tag_is_valid "$tag"; then
    echo "Error: invalid version $tag. $RELEASE_TAG_HELP" >&2
    return 1
  fi
  if release_tag_is_prerelease "$tag"; then
    if [ -n "$branch" ] && [ "$branch" != "$RELEASE_NEXT_BRANCH" ]; then
      echo "Error: a beta is cut from $RELEASE_NEXT_BRANCH, not $branch." >&2
      return 1
    fi
    printf '%s\n' "$RELEASE_NEXT_BRANCH"
  else
    if [ -n "$branch" ] && [ "$branch" != main ]; then
      echo "Error: a stable release is cut from main, not $branch." >&2
      return 1
    fi
    printf '%s\n' main
  fi
}

# release_next_follow_main: after a stable release, bring origin/next up to origin/main. Run from
# the repo root. A missing next is created at main, a next that holds main is left alone, a next
# that main contains is fast-forwarded, otherwise main is merged into next with a merge commit
# `chore(release): merge main into next` (built with git merge-tree, no checkout). Pushes are
# never forced; a conflict pushes nothing and names the files. Prints one line. Also run it after
# merging a pull request on main, so the next beta carries it.
release_next_follow_main() {
  local nb="$RELEASE_NEXT_BRANCH" main next tree merge out
  git fetch --quiet origin || { echo "next follow: cannot fetch origin" >&2; return 1; }
  main=$(git rev-parse -q --verify "refs/remotes/origin/main^{commit}") ||
    { echo "next follow: no origin/main" >&2; return 1; }
  next=$(git rev-parse -q --verify "refs/remotes/origin/$nb^{commit}") || next=""
  if [ -n "$next" ] && git merge-base --is-ancestor "$main" "$next"; then
    echo "$nb already holds main ${main:0:12}"
    return 0
  fi
  if [ -z "$next" ] || git merge-base --is-ancestor "$next" "$main"; then
    git push --quiet origin "$main:refs/heads/$nb" || { echo "next follow: push of $nb failed" >&2; return 1; }
    if [ -z "$next" ]; then echo "$nb created at main ${main:0:12}"; else echo "$nb fast-forwarded to main ${main:0:12}"; fi
    return 0
  fi
  if ! out=$(git merge-tree --write-tree --name-only "$next" "$main"); then
    out=$(printf '%s\n' "$out" | sed -n '2,/^$/p' | sed '/^$/d' | head -10 | paste -sd ' ' -)
    echo "next follow: conflict merging main ${main:0:12} into $nb ($out), merge it by hand (plain merge, never force): nothing pushed" >&2
    return 1
  fi
  tree=$(printf '%s\n' "$out" | head -1)
  merge=$(git commit-tree "$tree" -p "$next" -p "$main" -m "chore(release): merge main into $nb") ||
    { echo "next follow: cannot create the merge commit" >&2; return 1; }
  git push --quiet origin "$merge:refs/heads/$nb" || { echo "next follow: push of $nb failed" >&2; return 1; }
  echo "merged main ${main:0:12} into $nb"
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

# The public CSMS repository. EVTIVITY_CSMS_REPO overrides it (tests use a local repo).
RELEASE_CSMS_REPO="${EVTIVITY_CSMS_REPO:-https://github.com/EVtivity/evtivity-csms.git}"

# The shared packages vendor/ bundles, built from the CSMS release by scripts/refresh-vendor.sh.
RELEASE_SHARED_PACKAGES=('@evtivity/ocpp-protocol' '@evtivity/load-rules')

# release_csms_tag_commit <tag>: print the commit the CSMS release tag points to (the peeled
# commit for an annotated tag). Exit 1 when the tag does not exist.
release_csms_tag_commit() {
  local tag="${1:?release_csms_tag_commit needs a tag}" refs commit
  refs=$(git ls-remote --tags "$RELEASE_CSMS_REPO" "refs/tags/$tag" "refs/tags/$tag^{}") || return 1
  commit=$(printf '%s\n' "$refs" | awk -v ref="refs/tags/$tag^{}" '$2 == ref { print $1 }')
  if [ -z "$commit" ]; then
    commit=$(printf '%s\n' "$refs" | awk -v ref="refs/tags/$tag" '$2 == ref { print $1 }')
  fi
  [ -n "$commit" ] || return 1
  echo "$commit"
}

# release_check_shared_packages <tag>: exit 0 when the bundled shared packages are the ones of the
# tag's CSMS release: vendor/ holds exactly one tarball per shared package, named for the tag's
# version (`evtivity-ocpp-protocol-X.Y.Z[-beta.N].tgz`), each tarball's own manifest carries that
# name and version, package.json pins each package to its tarball (`file:vendor/...`), and
# package-lock.json locks each at that version from that tarball with the tarball's integrity.
# Prints each problem. Run from the repo root.
release_check_shared_packages() {
  local tag="${1:?release_check_shared_packages needs a tag}"
  release_tag_is_valid "$tag" || { echo "invalid tag $tag" >&2; return 1; }
  RELEASE_VERSION="${tag#v}" node -e '
    const { execFileSync } = require("child_process");
    const { createHash } = require("crypto");
    const fs = require("fs");
    const version = process.env.RELEASE_VERSION;
    const names = process.argv.slice(1);
    const tarball = (name) => `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
    const problems = [];
    let present = [];
    try {
      present = fs.readdirSync("vendor").sort();
    } catch {
      problems.push("vendor/ is missing: run scripts/refresh-vendor.sh v" + version);
    }
    const expected = names.map(tarball).sort();
    for (const file of present) {
      if (!expected.includes(file)) problems.push(`vendor/${file} is not a shared package tarball of ${version}`);
    }
    const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
    const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
    for (const name of names) {
      const file = `vendor/${tarball(name)}`;
      const spec = `file:${file}`;
      if (!present.includes(tarball(name))) {
        problems.push(`${file} is missing`);
      } else {
        let inner;
        try {
          inner = JSON.parse(execFileSync("tar", ["-xzOf", file, "package/package.json"], { encoding: "utf8" }));
        } catch {
          inner = undefined;
        }
        if (inner?.name !== name || inner?.version !== version) {
          problems.push(`${file} carries ${inner?.name ?? "no package"}@${inner?.version ?? "no version"}, expected ${name}@${version}`);
        }
        const integrity = "sha512-" + createHash("sha512").update(fs.readFileSync(file)).digest("base64");
        const locked = (lock.packages ?? {})[`node_modules/${name}`];
        if (locked?.version !== version || locked?.resolved !== spec || locked?.integrity !== integrity) {
          problems.push(`${name} is locked at ${locked?.version ?? "nothing"} from ${locked?.resolved ?? "nowhere"} in package-lock.json, expected ${version} from ${spec} with the integrity of ${file}`);
        }
      }
      const pinned = (pkg.dependencies ?? {})[name];
      if (pinned !== spec) {
        problems.push(`${name} is pinned to ${pinned ?? "nothing"} in package.json, expected ${spec}`);
      }
    }
    for (const problem of problems) console.error(problem);
    process.exit(problems.length > 0 ? 1 : 0);
  ' "${RELEASE_SHARED_PACKAGES[@]}"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  set -euo pipefail
  fn="${1:?Usage: release-version.sh <function> [args...]}"
  shift
  case "$fn" in
    release_tag_is_valid | release_tag_is_prerelease | release_tag_channel | \
      release_base_version | release_sort_key | release_is_newer | release_latest_stable_tag | \
      release_latest_tag | release_previous_tag | release_push_branch | release_csms_tag_commit | \
      release_check_shared_packages | release_next_follow_main) "$fn" "$@" ;;
    *)
      echo "Unknown function: $fn" >&2
      exit 1
      ;;
  esac
fi
