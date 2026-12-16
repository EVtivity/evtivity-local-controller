#!/usr/bin/env bash
set -euo pipefail

# Cut a release of the EVtivity Local Controller (plan 19.2, LCD-73). Modelled
# on the EVtivity mobile app's scripts/release.sh. The LC releases under the tag of the CSMS
# release it ships with; the CSMS release process runs this script after the CSMS release is
# published.
#
# Usage:
#   scripts/release.sh v0.1.54                          # Bump, check, commit and tag locally
#   scripts/release.sh v0.1.54 --push                   # Same, then push the commit and the tag
#   scripts/release.sh v0.1.54-beta.1 --push --branch v0154
#
# A stable release pushes its commit to main, a beta to its v<digits> release branch. The push
# is `HEAD:refs/heads/<branch>` plus the tag in one atomic push (no force). The script refuses
# a dirty tree, an existing tag, a version not newer than the latest stable tag or the latest
# tag, bundled shared packages in vendor/ that are not the tag's version or that package.json and
# package-lock.json do not match (scripts/refresh-vendor.sh builds them), and a tag the public
# CSMS repository does not have. It bumps package.json and the lockfile root, runs
# typecheck, lint, format check, unit tests (the requirement list check included) and the
# release script tests, commits `release: version X.Y.Z` (a beta commits
# `release: prepare X.Y.Z`, never naming the channel) and tags. Any failure before the commit
# restores every file it changed. Pushing the tag starts .github/workflows/release.yml.
#
# Env: EVTIVITY_CSMS_REPO overrides the public CSMS repository URL (tests use a local repo).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=release-version.sh
source "$SCRIPT_DIR/release-version.sh"

PUSH=false
TAG=""
BRANCH_ARG=""
USAGE="Usage: scripts/release.sh vX.Y.Z[-beta.N] [--push] [--branch <release branch>]"

while [ $# -gt 0 ]; do
  case "$1" in
    --push) PUSH=true ;;
    --branch)
      if [ $# -lt 2 ] || [ -z "$2" ]; then
        echo "Error: --branch needs a branch name."
        exit 1
      fi
      BRANCH_ARG="$2"
      shift
      ;;
    --branch=*) BRANCH_ARG="${1#--branch=}" ;;
    v[0-9]*)
      if [ -n "$TAG" ]; then
        echo "Error: pass one version."
        exit 1
      fi
      TAG="$1"
      ;;
    *)
      echo "Unknown argument: $1"
      echo "$USAGE"
      exit 1
      ;;
  esac
  shift
done

if [ -z "$TAG" ]; then
  echo "Error: pass the version to release."
  echo "$USAGE"
  exit 1
fi
if ! release_tag_is_valid "$TAG"; then
  echo "Error: invalid version $TAG. $RELEASE_TAG_HELP"
  exit 1
fi
VERSION="${TAG#v}"

cd "$(git rev-parse --show-toplevel)"

CURRENT_BRANCH=$(git symbolic-ref -q --short HEAD || true)
if ! PUSH_BRANCH=$(release_push_branch "$TAG" "${BRANCH_ARG:-$CURRENT_BRANCH}"); then
  exit 1
fi

if [ -n "$(git status --porcelain)" ]; then
  echo "Error: the working tree has uncommitted changes. Commit or remove them first."
  git status --short
  exit 1
fi

if git remote get-url origin >/dev/null 2>&1; then
  if ! git fetch --quiet --tags origin; then
    echo "Error: could not fetch tags from origin."
    exit 1
  fi
fi

if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
  echo "Error: tag $TAG already exists. Release tags are never moved or reused."
  exit 1
fi

LATEST_STABLE=$(release_latest_stable_tag)
if [ -n "$LATEST_STABLE" ] && ! release_is_newer "$TAG" "$LATEST_STABLE"; then
  echo "Error: $TAG is not newer than the latest stable tag $LATEST_STABLE."
  exit 1
fi
LATEST=$(release_latest_tag)
if [ -n "$LATEST" ] && ! release_is_newer "$TAG" "$LATEST"; then
  echo "Error: $TAG is not newer than the latest tag $LATEST."
  exit 1
fi

if ! release_check_shared_packages "$TAG"; then
  echo "Error: vendor/ does not hold the $VERSION shared packages. Run scripts/refresh-vendor.sh $TAG and commit vendor/, package.json and package-lock.json first."
  exit 1
fi

if ! CSMS_COMMIT=$(release_csms_tag_commit "$TAG"); then
  echo "Error: the CSMS release $TAG does not exist in $RELEASE_CSMS_REPO. Release the CSMS first."
  exit 1
fi

echo "Tag:     $TAG ($(release_tag_channel "$TAG"))"
echo "Branch:  $PUSH_BRANCH"
echo "CSMS:    $TAG is commit $CSMS_COMMIT"
echo ""

BACKUP_DIR=$(mktemp -d)
RELEASE_COMMITTED=false
release_cleanup() {
  local status=$?
  if [ "$status" -ne 0 ] && [ "$RELEASE_COMMITTED" = false ]; then
    echo ""
    echo "Release failed: restoring package.json and package-lock.json."
    cp -p "$BACKUP_DIR/package.json" package.json
    cp -p "$BACKUP_DIR/package-lock.json" package-lock.json
  fi
  rm -rf "$BACKUP_DIR"
}
trap release_cleanup EXIT
cp -p package.json package-lock.json "$BACKUP_DIR/"

echo "Setting the version to $VERSION..."
release_set_version "$TAG"

run_check() {
  local name="$1"
  shift
  echo "--- $name"
  if ! "$@"; then
    echo ""
    echo "$name failed. Fix it before releasing."
    exit 1
  fi
}

run_check "Typecheck" npm run typecheck
run_check "Lint" npm run lint
run_check "Format check" npm run format:check
run_check "Unit tests and requirement list" env CI=true npm test
run_check "Script tests" npm run test:scripts
run_check "Base image rule" npm run check:node-image

if release_tag_is_prerelease "$TAG"; then
  RELEASE_SUBJECT="release: prepare ${VERSION%%-*}"
else
  RELEASE_SUBJECT="release: version $VERSION"
fi

git add package.json package-lock.json
git commit -q -m "$RELEASE_SUBJECT"
RELEASE_COMMITTED=true
git tag "$TAG"
echo "Committed $RELEASE_SUBJECT and tagged $TAG."

if [ "$PUSH" = false ]; then
  echo "Not pushed. To publish: git push --atomic origin HEAD:refs/heads/$PUSH_BRANCH refs/tags/$TAG"
  echo "To discard instead: git tag -d $TAG && git reset --hard HEAD~1"
  exit 0
fi

git push -q --atomic origin "HEAD:refs/heads/$PUSH_BRANCH" "refs/tags/$TAG"
echo "Pushed the release commit to $PUSH_BRANCH and $TAG. The release workflow builds, signs and publishes the image and creates the GitHub release."
