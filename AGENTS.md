# AGENTS.md

Guidance for AI coding agents working in the EVtivity Local Controller repository. Humans: see `CONTRIBUTING.md` and the docs at https://www.evtivity.com/docs/csms/local-controllers.

## Project

An OCPP Local Controller that runs on a site gateway between charging stations and a CSMS: any OCPP CSMS in Universal mode (the default), the EVtivity CSMS in EVtivity mode. It relays OCPP 1.6, 2.0.1 and 2.1 unchanged, keeps authorization, power sharing and transaction data working while the CSMS is unreachable, and replays the queued messages when the CSMS is back. TypeScript (strict, ESM), Node.js 26.15 or later.

## Commands

```bash
npm ci --no-audit --no-fund --loglevel=error
npm run dev           # tsx watch src/main.ts, LC_BOOTSTRAP_FILE=<bootstrap.json>
npm run build         # tsc -p tsconfig.build.json to dist/
npm run typecheck     # TypeScript 7 on src/ and test/
npm run lint          # ESLint (typescript-eslint on the TypeScript 6 API)
npm run format:check  # Prettier
npm test              # Vitest unit tests, source guards and the requirement list check
npm run test:integration -- test/integration/<file>.test.ts  # one integration file at a time
npx tsx test/mutation/<offline|zone|firmware|native|universal|certificates|conformance-fixes>.ts  # mutation checks of the safety tests
MUTATION_MODE=universal npx tsx test/mutation/zone.ts  # only the mode-specific mutations, against that mode's tests
npm run test:load     # store load test, run in the image: docker build --target loadtest
npm run test:scripts  # shell tests of scripts/ and docker/updater/
npm run check:node-image  # base image rule
packaging/linux/smoke.sh  # the Linux packages in systemd containers (needs Docker)
```

`test/integration/csms.test.ts` runs against a real CSMS checkout and needs `CSMS_DIR`; the other integration files use the CSMS stub in `src/testing/`.

## Toolchain

- Node 26 (`engines` `^26.15.0`, `.nvmrc` 26.15.0, the image Node; `engine-strict=true` in `.npmrc`).
- TypeScript 7 compiles and type checks. It ships no compiler API, so `typescript` in `package.json` is an npm alias of `@typescript/typescript6` for typescript-eslint, and `@typescript/native` is the alias of `typescript@7` that provides `tsc`.
- `tsconfig.json`: ES2024, NodeNext, `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `noImplicitReturns`, `verbatimModuleSyntax`, `skipLibCheck` false. `test/tsconfig.json` covers `test/`.
- Every `.ts` and `.js` file starts with the BSL 1.1 header (`eslint --fix` adds it):
  `// Copyright (c) 2026-2027 EVtivity. All rights reserved.` and `// SPDX-License-Identifier: BUSL-1.1`.
- Prettier: single quotes, trailing commas, 100 columns, 2 spaces.
- Shared code comes from the CSMS as `@evtivity/ocpp-protocol` and `@evtivity/load-rules`, bundled in `vendor/` as tarballs built from a CSMS release and pinned with `file:vendor/...`. Installs and image builds need no token. The maintainers refresh them for each release; never edit `vendor/` by hand, and never copy CSMS code into this repository.

## Layout

- `src/main.ts`: bootstrap file, startup line, wiring. `src/controller.ts` builds the controller.
- `src/<module>/`: `station-server`, `csms-link`, `bridge`, `credentials-cache`, `offline-queue`, `auth`, `load-balancer`, `device-model`, `own-handlers`, `store`, plus `ocpp16/`, `zone/` (power sharing), `firmware/` (updates, resets, published files) `lib/` (clock, ids, logger, bootstrap, keys), `mode/` (Universal and EVtivity mode) and `admin/` (the admin page; every UI element is a component of `admin/ui.ts`, and no other admin file holds an HTML tag). The member command guard is `zone/member-guard.ts`; the third-party CSMS test double is `src/testing/third-party-csms.ts`. Tests sit beside the code (`*.test.ts`). A module stub throws `NotImplementedError`.
- `test/`: integration, load, property and mutation tests, fixtures, source guards and the requirement list check (`test/README.md`).
- `src/native/`: installs without a container: the launcher that starts the active release, the updater, the setup command. `packaging/` builds the payloads and the Linux, Windows and macOS installers from it.
- `docker/`: `Dockerfile` (base pinned by digest), `compose.dev.yml`, `updater/` (the host update helper and its systemd units).
- `scripts/`: release version, changelog, base image, commit message and smoke scripts, with their tests.

## Commits

- Conventional Commit subjects; the commit-msg hook checks them and the release notes read them.
- No co-author trailers or AI attribution lines in commit messages; the hook refuses them.

## Safety Rules

The controller controls charging power, station access and transaction data, so almost every change is safety-critical:

- Tests of each failure case: a reply lost, late, duplicated or refused, a timeout, a disconnect, a restart with stale state.
- Fail closed: an unreadable limit or budget counts as the safest value, never as no limit.
- No fixed sleeps in tests; inject the clock.
- Mutation-check new safety assertions (`test/mutation/`).
- Stubs fail loud; never replace a stub with a silent default.
- The load management rules come only from `@evtivity/load-rules`; the source guard in `test/guards/` fails on a local copy.
