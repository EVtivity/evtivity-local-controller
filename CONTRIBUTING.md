# Contributing to the EVtivity Local Controller

We welcome contributions from the community. This document explains the process.

## Contributor License Agreement

All contributors must agree to the [Contributor License Agreement](CLA.md) before their first contribution can be merged. The CLA assigns copyright of your contribution to EVtivity, which allows us to maintain dual licensing (BSL 1.1 for the public release, commercial licenses for production use).

You indicate agreement by signing the CLA in your pull request, as the pull request template describes.

## Getting Started

1. Fork the repository.
2. Create a feature branch from `main`.
3. Make your changes.
4. Run `npm run typecheck && npm run lint && npm run format:check && npm test && npm run test:scripts` before submitting. The husky hooks run lint-staged and the commit message check.
5. Open a pull request against `main`, even while a beta is in progress on `next`. Maintainers carry merged changes to `next`. Maintainers run the integration tests before merging changes to the relay, offline operation, power sharing or updates.

## What We Accept

- Bug fixes with a clear description of the problem and reproduction steps.
- Test coverage improvements.
- Documentation corrections and improvements.
- Performance improvements with measurements showing the improvement.

## What Requires Discussion First

Open an issue before starting work on:

- New features or significant changes to existing behavior.
- Changes to the store schema.
- New dependencies.
- Architectural changes.

## Code Standards

- TypeScript strict mode. No `any` types without justification.
- Follow existing patterns in the codebase.
- Write tests for all changes. Unit tests sit beside the code; integration tests live in `test/integration/`.
- The controller controls charging power, station access and transaction data. A change to those areas needs tests of its failure cases (lost, late or refused replies, disconnects, restarts) and must fail closed.
- Never copy CSMS code into this repository. Shared code comes from the `@evtivity/ocpp-protocol` and `@evtivity/load-rules` packages, bundled in `vendor/` as tarballs built from a CSMS release. You need no token to install or build. Do not change `vendor/`; maintainers refresh it with `scripts/refresh-vendor.sh` for each release.
- Every new `.ts` and `.js` file starts with the BSL 1.1 header. `npx eslint --fix` adds it.
- Use Conventional Commit subjects. The release notes read them.
- All tests must pass before a PR will be reviewed.

## Pull Request Process

1. Fill out the PR template completely.
2. Sign the CLA.
3. Ensure CI passes (typecheck, lint, format, tests).
4. A maintainer will review your PR. Address any feedback.
5. Once approved, a maintainer will merge the PR.

## License

By contributing, you agree that your contributions will be licensed under the [Business Source License 1.1](LICENSE) and that you assign copyright to EVtivity as described in the [CLA](CLA.md).
