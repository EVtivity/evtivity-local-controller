// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Mutation check of the Universal mode safety tests (plan docs/plans/2026-12-18-universal-mode.md,
// safety spec 6): each mutation breaks one rule in the source, runs the tests that guard it,
// expects them to fail, and restores the file.
// Prints KILLED or SURVIVED per mutation; exit 1 when one survives or no longer applies.
// Usage: npx tsx test/mutation/universal.ts [UM1 UM2 ...]

import { runMutations, type Mutation } from './runner.js';

const INTEGRATION = (file: string): string[] => [
  'npm',
  'run',
  'test:integration',
  '--',
  `test/integration/${file}.test.ts`,
];

const MUTATIONS: Mutation[] = [
  {
    name: 'UM1 an upgraded EVtivity store starts in Universal mode (D6)',
    file: 'src/mode/index.ts',
    from: '      EVTIVITY_DATA_KEYS.some((key) => store.internal(key) !== undefined);',
    to: '      false;',
    tests: ['src/mode/index.test.ts'],
  },
  {
    name: 'UM2 the stored mode wins over the bootstrap (U7)',
    file: 'src/mode/index.ts',
    from: "    if (bootstrapMode !== undefined) return new ModeState(bootstrapMode, 'bootstrap', store);\n",
    to: '',
    tests: ['src/mode/index.test.ts'],
  },
  {
    name: 'UM3 EVtivity mode starts without the own credentials',
    file: 'src/lib/bootstrap.ts',
    from: "    if (value.mode === 'evtivity') {",
    to: '    if (false) {',
    tests: ['src/lib/bootstrap.test.ts'],
  },
  {
    name: 'UM4 Universal mode waits for an own boot to be healthy',
    file: 'src/lib/health.ts',
    from: "  return state.stationServer && (state.mode === 'universal' || state.ownBoot === 'accepted');",
    to: "  return state.stationServer && state.ownBoot === 'accepted';",
    tests: ['src/lib/health.test.ts'],
  },
  {
    name: 'UM5 the CSMS stays reachable forever after the last member socket closed (6.2)',
    file: 'src/csms-link/reachability.ts',
    from: '    return this.#o.now() - this.#allClosedAtMs < this.#o.offlineThresholdS() * 1000;',
    to: '    return true;',
    tests: ['src/csms-link/reachability.test.ts'],
  },
  {
    name: 'UM6 EVtivity mode counts member sockets as the CSMS link',
    file: 'src/csms-link/reachability.ts',
    from: "    if (this.#o.mode === 'evtivity') return this.#o.ownOpen();",
    to: "    if (this.#o.mode === 'evtivity') return this.#o.ownOpen() || this.#o.memberSocketsOpen() > 0;",
    tests: ['src/csms-link/reachability.test.ts'],
  },
  {
    name: 'UM7 Universal mode opens the own connection (4.3)',
    file: 'src/controller.ts',
    from: "  if (mode === 'evtivity') own.connect();",
    to: '  own.connect();',
    tests: [],
    command: INTEGRATION('universal'),
  },
  {
    name: 'UM8 Universal mode admits stations with no CSMS set up',
    file: 'src/controller.ts',
    from: '  if (!csmsConfigured) {\n    members.setBlocked(true);',
    to: '  if (false) {\n    members.setBlocked(true);',
    tests: [],
    command: INTEGRATION('universal'),
  },
];

runMutations(MUTATIONS, process.argv);
