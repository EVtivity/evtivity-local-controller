# Releases

No release is planned yet. `scripts/release.sh` refuses to run until `RELEASES_ENABLED` is set to `true` in its own commit.

- Tags: `vX.Y.Z` stable and `vX.Y.Z-beta.N` beta, with its own version line from `v0.1.0` (`scripts/release-version.sh`).
- Branches: `main` for stable releases, `v<digits>` release branches for betas (`v020` for v0.2.0).
- `scripts/release.sh <tag> [--push] [--branch <name>]` bumps the version, runs every gate locally, commits, tags and pushes atomically.
- A pushed tag runs `.github/workflows/tag.yml`: multi-arch image to `ghcr.io/evtivity/evtivity-local-controller`, SBOM and provenance attestations, cosign keyless signature, GitHub release with notes from `scripts/generate-changelog.sh`.
