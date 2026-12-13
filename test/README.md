# Tests

Unit tests live beside the code in `src/` (`*.test.ts`). This folder holds the rest:

- `integration/`: a real LC process, simulator stations and the CSMS integration stack (plan section 13). Not run by `npm test`.
- `load/`: the store load test (plan task 2.9), run by `npm run test:load` inside the LC image. Not run by `npm test`.
- `property/`: the LC cycle property test (plan 10.4).
- `guards/`: source guards run by `npm test`: one copy of the load management rules (`no-duplicate-rules.test.ts`, plan 10.4, I2) and the state model (`state-model.test.ts`, 10.2).
- `fixtures/`: bootstrap files, dev certificates, zone configurations and recorded frames.
- `requirements.test.ts`: fails when a requirement id in `requirements.ts` has no named test.
