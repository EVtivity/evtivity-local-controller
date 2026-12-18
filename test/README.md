# Tests

Unit tests live beside the code in `src/` (`*.test.ts`). This folder holds the rest:

- `integration/`: a real controller process, simulator stations and a CSMS stub, one file at a time (`npm run test:integration -- test/integration/<file>.test.ts`). `csms.test.ts` runs against the real EVtivity CSMS and needs `CSMS_DIR`. `universal.test.ts` runs Universal mode against the third-party CSMS test double, `admin.test.ts` the admin page. Not run by `npm test`.
- `load/`: the store load test, run by `npm run test:load` inside the controller image. Not run by `npm test`.
- `property/`: the property test of the controller's power sharing cycle.
- `guards/`: source guards run by `npm test`: one copy of the load management rules (`no-duplicate-rules.test.ts`: the controller imports the rules from `@evtivity/load-rules` and never redefines them) and the state model (`state-model.test.ts`).
- `mutation/`: mutation checks of the safety tests (`npx tsx test/mutation/<file>.ts`).
- `smoke/`: the image smoke driver that `scripts/smoke.sh` runs against a built image.
- `fixtures/`: bootstrap files.
- `requirements.test.ts`: fails when a requirement id in `requirements.ts` has no named test.
