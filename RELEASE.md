# Releases

The Local Controller releases with the EVtivity CSMS, under the same tag and version (docs/decisions.md LCD-73). No release is cut without the owner's decision.

- Tags: the CSMS grammar and version line, `vX.Y.Z` stable and `vX.Y.Z-beta.N` beta (`scripts/release-version.sh`). No alpha, rc, nightly or build metadata. LC `v0.1.54-beta.2` ships with CSMS `v0.1.54-beta.2`, LC `v0.1.54` with CSMS `v0.1.54`.
- Version: `package.json` carries it. The LC reports it as the `firmwareVersion` of its own BootNotification, and the image carries it as the `org.opencontainers.image.version` label. The CSMS compares it with `LOCAL_CONTROLLER_COMPATIBLE_RANGE`.
- Branches: `main` for stable releases, `v<digits>` release branches for betas (`v0154` for v0.1.54), merged into `main` before the stable tag.
- Shared packages: a release pins `@evtivity/ocpp-protocol` and `@evtivity/load-rules` to exactly its own version, installed from GitHub Packages. `scripts/release.sh` and the release workflow refuse `vendor/`, a `file:` or range pin, a lock entry not from the registry, or another version.

## Cutting a release

From the private CSMS repo, after the CSMS release is published: `internal-scripts/lc-release.sh v<version> --dry-run`, then the same without `--dry-run`. It waits for the CSMS release, checks the release branch, runs `scripts/release.sh` here and watches the release workflow.

`scripts/release.sh <tag> [--push] [--branch <name>]` refuses a dirty tree, a beta outside its `v<digits>` branch, a stable outside `main`, an existing tag, a version not newer than the latest stable or latest tag, the shared package problems above and a tag the public CSMS repository does not have. It bumps `package.json` and the lockfile root, runs typecheck, lint, format check, unit tests, the script tests and the base image rule, commits `release: version X.Y.Z` (a beta commits `release: prepare X.Y.Z`, never naming the channel), tags, and with `--push` pushes the commit and the tag in one atomic push.

## Release workflow

A pushed tag runs `.github/workflows/release.yml`:

- Checks the tag grammar, `package.json`, the shared package pins and the CSMS tag, then the unit tests and checks.
- Builds `linux/amd64` and `linux/arm64` natively, one runner each, and joins them into one index on `ghcr.io/evtivity/evtivity-local-controller` with SBOM and provenance attestations.
- Image tags: a beta gets `X.Y.Z-beta.N` and `beta`; a stable gets `X.Y.Z`, `X.Y`, `X`, `latest` and `stable`. The numbered tag never moves.
- Does not sign the image (LCD-74): the controller and its updater install only images from the pinned repository, named by digest, like the other EVtivity repositories.
- Creates the GitHub release with the SPDX SBOM and notes from `scripts/generate-changelog.sh`: a beta compares against the previous tag of any kind and is a prerelease, never Latest; a stable compares against the previous stable tag.

## Private repository

GitHub creates a new package private: the package inherits the access permissions of the repository its `org.opencontainers.image.source` label names, not its visibility. So the image `ghcr.io/evtivity/evtivity-local-controller` and the layer cache `ghcr.io/evtivity/evtivity-local-controller-buildcache` stay private while this repository is private, and pulls need a token with `read:packages`. When the repository turns public (plan D1), set the image package to public in the organization's package settings (Change visibility); this cannot be undone. The shared packages on GitHub Packages must grant this repository read access, so the workflow's token installs them.
