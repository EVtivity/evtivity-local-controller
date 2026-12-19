# Tests

Unit tests live beside the code in `src/` (`*.test.ts`). This folder holds the rest:

- `integration/`: a real controller process, simulator stations and a CSMS stub, one file at a time (`npm run test:integration -- test/integration/<file>.test.ts`). `csms.test.ts` runs against the real EVtivity CSMS and needs `CSMS_DIR`. `relay`, `offline`, `firmware`, `process`, `profile3` and the zone, guard and takeover tests of `universal.test.ts` run in both modes (`src/testing/modes.ts`: Universal mode against the third-party CSMS test double, EVtivity mode against the CSMS stub and its own connection); a test that needs the own connection says so and runs in EVtivity mode only. `admin.test.ts` tests the admin page, `admin-browser.test.ts` its first-run setup, sign-in, labels, stylesheet and a confirmed removal in headless Chromium, with one screenshot per page (desktop and phone, light and dark) in `test-results/admin-pages/` (playwright-core; install the browser once with `npx playwright-core install chromium-headless-shell`), `zone.test.ts` the CSMS zone messages. Not run by `npm test`.
- `load/`: the store load test, run by `npm run test:load` inside the controller image. Not run by `npm test`.
- `property/`: the property test of the controller's power sharing cycle.
- `guards/`: source guards run by `npm test`: one copy of the load management rules (`no-duplicate-rules.test.ts`: the controller imports the rules from `@evtivity/load-rules` and never redefines them) and the state model (`state-model.test.ts`).
- `mutation/`: mutation checks of the safety tests (`npx tsx test/mutation/<file>.ts`). `MUTATION_MODE=universal` or `evtivity` runs each mutation of shared code against only that mode's tests.
- `smoke/`: the image smoke driver that `scripts/smoke.sh` runs against a built image.
- `fixtures/`: bootstrap files.
- `requirements.test.ts`: fails when a requirement id in `requirements.ts` has no named test.
