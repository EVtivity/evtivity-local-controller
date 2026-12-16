# CLAUDE.md

Guidance for coding agents working in this repository. Private file: remove it, or pass the leak audit, before the repository turns public (plan Task 0.3).

## What This Is

The EVtivity Local Controller (LC): an OCPP Local Controller that runs as one container on a site gateway between charging stations and the EVtivity CSMS. The design, safety spec and task list live in the CSMS private repo plan `docs/plans/2026-12-12-evtivity-local-controller.md` (branch `plan/local-controller`). Read it before any change: section 7 (architecture), 10 (safety spec), 14 (tasks), 17 to 19 (decisions and this repository).

## Commands

```bash
npm install --no-audit --no-fund --loglevel=error
npm run dev           # tsx watch src/main.ts, LC_BOOTSTRAP_FILE=<bootstrap.json>
npm run build         # tsc -p tsconfig.build.json to dist/
npm run typecheck     # tsc 7.0.2 on src/ and test/
npm run lint          # eslint . (typescript-eslint on @typescript/typescript6)
npm run format:check  # prettier --check
npm test              # vitest run (unit tests, source guards, the requirement list check)
npm run test:integration -- test/integration/<file>.test.ts  # one integration file
npm run test:integration -- test/integration/csms.test.ts  # against the real CSMS: CSMS_DIR, migrated CSMS integration database
npx tsx test/mutation/offline.ts      # mutation check of the Phase 4 safety tests
npx tsx test/mutation/zone.ts         # mutation check of the Phase 5 safety tests
npx tsx test/mutation/firmware.ts     # mutation check of the Phase 6 safety tests
npm run test:load     # store load test (Task 2.9), run in the image: docker build --target loadtest
npm run test:scripts  # shell tests of scripts/ and the updater skeleton
npm run check:node-image  # base image rule
```

Keep output small: `NO_COLOR=1 FORCE_COLOR=0`, `--silent=passed-only` for Vitest, `npx eslint --quiet`, logs to a file with only the exit code and failing lines printed.

## Toolchain

- Node 26 (`engines` `^26.15.0`, `.nvmrc` 26.15.0 (the image Node; a bare 26 let setup-node pick an older cached 26.x), `engine-strict=true` in `.npmrc`).
- TypeScript 7.0.2 compiles and type checks. It ships no compiler API, so `typescript` in `package.json` is an npm alias of `@typescript/typescript6` for typescript-eslint, and `@typescript/native` is the alias of `typescript@7.0.2` that provides `tsc` (the TypeScript 7.0 release notes' side-by-side setup, plan F17).
- `tsconfig.json`: ES2024, NodeNext, the CSMS strict flags (`strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `noImplicitReturns`), `verbatimModuleSyntax`, explicit `rootDir` `src` and `types` `["node"]`, `skipLibCheck` false. `test/tsconfig.json` covers `test/`.
- Every `.ts` and `.js` file starts with the BSL 1.1 header (`eslint --fix` adds it):
  `// Copyright (c) 2026 EVtivity. All rights reserved.` and `// SPDX-License-Identifier: BUSL-1.1`.
- Prettier: single quotes, trailing commas, 100 columns, 2 spaces.
- Shared code comes from the CSMS as `@evtivity/ocpp-protocol` and `@evtivity/load-rules` on GitHub Packages (`.npmrc`, `NODE_AUTH_TOKEN`), pinned to exact versions, moved in their own commit with their tests. Never copy CSMS code into this repository. Until their first publish they install from the packed tarballs in `vendor/` (`file:` entries, docs/decisions.md LCD-01); switch to the published versions in one commit.

## Layout

- `src/main.ts`: bootstrap file, startup line, wiring.
- `src/<module>/`: one folder per module of plan 7.3 (`station-server`, `csms-link`, `bridge`, `credentials-cache`, `offline-queue`, `auth`, `load-balancer`, `device-model`, `own-handlers`, `store`), plus `ocpp16/` (7.8), `zone/` (Phase 5), `firmware/` (Phase 6: updates, resets, published files) and `lib/` (clock, `lc-` ids, logger, bootstrap). Tests sit beside the code (`*.test.ts`). A module stub throws `NotImplementedError` naming its plan task.
- `test/`: integration, load and property tests, fixtures, the requirement list check (`requirements.ts`). `test/guards/`: the one-copy guard of the load rules (I2) and the state model guard (10.2).
- `docker/`: `Dockerfile` (base pinned by digest), `compose.dev.yml`, `updater/` (the host updater service and its systemd units, F2, docs/decisions.md LCD-62).
- `scripts/`: `release.sh` and `release-version.sh` (release under the tag of the CSMS release the controller ships with, cut through the CSMS `internal-scripts/lc-release.sh`; see `RELEASE.md`), `generate-changelog.sh`, `check-node-image.sh`, `check-commit-msg.sh`, `smoke.sh`, with their tests.
- `docs/operators/`: what ships with the source for operators.

## Commit Rules (workspace)

- Commit only as `EVtivity Admin <evtivity@gmail.com>`. Set `git config user.name "EVtivity Admin"` and `git config user.email evtivity@gmail.com` in every fresh clone or worktree and check `git log -1 --format='%an <%ae>'` after. Clone and push through `ssh://git@evtivity.github.com/evtivity/evtivity-local-controller.git`.
- No Co-Authored-By or any AI attribution; the commit-msg hook refuses it. English only. Never mention alpha or beta in a commit message.
- Conventional Commit subjects (the hook checks them; the release notes read them).
- While the repository is private, every commit subject ends with ` [skip ci]`; a commit that changes a workflow may omit it to prove the workflow. Never wait on or debug this repository's CI to cut a release.
- Never commit without an explicit instruction. Never cut a release or push a tag without the owner's decision.

## Safety-Critical Rules

The LC controls charging power, station access and transaction data: almost every change is safety-critical. Follow the CSMS rule `.claude/rules/safety-critical-changes.md` in the CSMS private repo: the plan's safety spec (section 10) before code, unit and integration tests of each failure case, mutation-checked assertions, no fixed sleeps (inject the clock), and an independent review of the finished branch before merge. Stubs fail loud; never replace a stub with a silent default.

## Decisions

Decide engineering choices by the plan's recommendations (sections 17 and 18) and record each choice in `docs/decisions.md` (this repository never changes the CSMS repos). Ask the owner only for real owner decisions, and list them in your report instead of asking yourself.
