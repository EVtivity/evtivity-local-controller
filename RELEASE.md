# Releases

The Local Controller releases with the EVtivity CSMS, under the same tag and version. Maintainers cut each release after the CSMS release it ships with.

- Tags: the CSMS grammar and version line, `vX.Y.Z` stable and `vX.Y.Z-beta.N` beta (`scripts/release-version.sh`). No alpha, rc, nightly or build metadata. LC `v0.1.54-beta.2` ships with CSMS `v0.1.54-beta.2`, LC `v0.1.54` with CSMS `v0.1.54`.
- Version: `package.json` carries it. The LC reports it as the `firmwareVersion` of its own BootNotification, and the image carries it as the `org.opencontainers.image.version` label. The CSMS compares it with `LOCAL_CONTROLLER_COMPATIBLE_RANGE`.
- Branches: `main` for stable releases, `v<digits>` release branches for betas (`v0154` for v0.1.54), merged into `main` before the stable tag.
- Shared packages: `vendor/` bundles `@evtivity/ocpp-protocol` and `@evtivity/load-rules` as tarballs built from the CSMS release of the same tag, so installs and image builds need no token. `scripts/refresh-vendor.sh <tag>` clones the public CSMS repository at the tag, stages both packages with the CSMS's own `scripts/stage-shared-packages.mjs`, packs them with `npm pack`, replaces `vendor/`, pins `package.json` to the tarballs and updates `package-lock.json`. `scripts/release.sh` and the release workflow refuse a release when `vendor/` holds anything but the two tarballs of the release's version, a tarball's own manifest names another package or version, or `package.json` and `package-lock.json` do not pin and lock exactly those tarballs with their integrity.

## Cutting a release

The CSMS release process cuts the controller release after the CSMS release is published:

1. On the release branch (a beta) or `main` (a stable), run `scripts/refresh-vendor.sh <tag>` at the CSMS release tag, then `npm ci`, and commit `vendor/`, `package.json` and `package-lock.json` (for example `build: refresh the bundled shared packages`).
2. Run `scripts/release.sh <tag> --push` (the CSMS repository's `internal-scripts/lc-release.sh` waits for the CSMS release, checks the branch, runs it and watches the release workflow).

`scripts/release.sh <tag> [--push] [--branch <name>]` refuses a dirty tree, a beta outside its `v<digits>` branch, a stable outside `main`, an existing tag, a version not newer than the latest stable or latest tag, the shared package problems above and a tag the public CSMS repository does not have. It bumps `package.json` and the lockfile root, runs typecheck, lint, format check, unit tests, the script tests and the base image rule, commits `release: version X.Y.Z` (a beta commits `release: prepare X.Y.Z`, never naming the channel), tags, and with `--push` pushes the commit and the tag in one atomic push.

## Release workflow

A pushed tag runs `.github/workflows/release.yml`:

- Checks the tag grammar, `package.json`, the bundled shared packages and the CSMS tag, then the unit tests and checks.
- Builds `linux/amd64` and `linux/arm64` natively, one runner each, and joins them into one index on `ghcr.io/evtivity/evtivity-local-controller` with SBOM and provenance attestations.
- Image tags: a beta gets `X.Y.Z-beta.N` and `beta`; a stable gets `X.Y.Z`, `X.Y`, `X`, `latest` and `stable`. The numbered tag never moves.
- Does not sign the image (LCD-74): the controller and its updater install only images from the pinned repository, named by digest, like the other EVtivity repositories.
- Creates the GitHub release with the SPDX SBOM and notes from `scripts/generate-changelog.sh`: a beta compares against the previous tag of any kind and is a prerelease, never Latest; a stable compares against the previous stable tag.

## Image and package visibility

GitHub creates a new package private: the package inherits the access permissions of the repository its `org.opencontainers.image.source` label names, not its visibility. The image `ghcr.io/evtivity/evtivity-local-controller` and the layer cache `ghcr.io/evtivity/evtivity-local-controller-buildcache` therefore start private, and pulls need a token with `read:packages` until a maintainer sets the image package to public in the organization's package settings (Change visibility, which cannot be undone).
