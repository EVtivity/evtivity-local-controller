// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Mutation check of the Phase 5 safety tests (the zone cycle, the budget, the zone status, the
// member readings, the 1.6 cut-off reserve): each mutation breaks one rule in the source, runs
// the tests that guard it, expects them to fail, and restores the file.
// Prints KILLED or SURVIVED per mutation; exit 1 when one survives or no longer applies.
// Usage: npx tsx test/mutation/zone.ts [Z1 Z3 ...]
// No Z2: the cycle's own hold of raises beside an unaccepted cut is a second layer; the
// package's entriesForRaises refuses the same raises (RaiseBasisChanged), so no test can tell.

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const CYCLE = ['src/load-balancer/index.test.ts', 'test/property/zone-cycle.test.ts'];

const MUTATIONS = [
  {
    name: 'Z1 no budget bound (I11)',
    file: 'src/load-balancer/zone-tree.ts',
    from: '  const tree = live(root);',
    to: '  budgetKw = Number.POSITIVE_INFINITY;\n  const tree = live(root);',
    tests: CYCLE,
  },
  {
    name: 'Z3 send before the record (I3)',
    file: 'src/load-balancer/index.ts',
    from: '    let entries = entriesForCuts(applied, previous, lowered, new Set(), nowMs);\n    version = await records.write(version, entries);\n    const loweredReplies = await send(lowered);',
    to: '    let entries = entriesForCuts(applied, previous, lowered, new Set(), nowMs);\n    const loweredReplies = await send(lowered);\n    version = await records.write(version, entries);',
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z4 budget answered before it is stored (I12)',
    file: 'src/load-balancer/index.ts',
    from: '      await budget.set(kw, o.scheduler.now());',
    to: '      void budget.set(kw, o.scheduler.now()).catch(() => undefined);',
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z5 status always bounded (I13)',
    file: 'src/load-balancer/index.ts',
    from: '      bounded: countedKw != null && countedKw <= budgetKw + EPSILON_KW,',
    to: '      bounded: true,',
    tests: CYCLE,
  },
  {
    name: 'Z6 a boot keeps the record (R7)',
    file: 'src/load-balancer/index.ts',
    from: "booted.has(e.stationId) ? { ...e, limit: limitTransition(e.limit, { type: 'boot' }) } : e,",
    to: 'e,',
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z7 reserve in force before it is accepted (F12)',
    file: 'src/load-balancer/index.ts',
    from: "reserve.set(stationId, id != null && record?.state === 'accepted' && !pending.has(id));",
    to: 'reserve.set(stationId, id != null);',
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z8 an untrusted reading counts as 0 (LCD-58)',
    file: 'src/zone/state.ts',
    from: "const kw = read === 'invalid' || read > ceiling ? ceiling : read;",
    to: "const kw = read === 'invalid' ? 0 : read;",
    tests: ['src/zone/state.test.ts'],
  },
  {
    name: 'Z9 malformed sampled value read',
    file: 'src/zone/state.ts',
    from: "      if (!isObject(sv) || sv['measurand'] !== POWER || sv['phase'] != null) continue;",
    to: "      if ((sv as Record<string, unknown>)['measurand'] !== POWER || (sv as Record<string, unknown>)['phase'] != null) continue;",
    tests: ['src/zone/state.test.ts'],
  },
  {
    name: 'Z10 observer error breaks the relay',
    file: 'src/bridge/session.ts',
    from: "    try {\n      read();\n    } catch (err) {\n      deps.logger.error({ err, stationId }, 'zone state not updated from a station message');\n    }",
    to: '    read();',
    tests: ['src/bridge/session.test.ts'],
  },
];

const only = process.argv.slice(2);
let failed = 0;
for (const m of MUTATIONS) {
  if (only.length > 0 && !only.includes(m.name.split(' ')[0] ?? '')) continue;
  const original = readFileSync(m.file, 'utf8');
  if (original.split(m.from).length !== 2) {
    console.log(`${m.name} NOT APPLICABLE (source changed)`);
    failed++;
    continue;
  }
  writeFileSync(m.file, original.replace(m.from, m.to));
  let killed = false;
  try {
    execFileSync('npx', ['vitest', 'run', ...m.tests], {
      stdio: 'ignore',
      env: { ...process.env, NO_COLOR: '1' },
    });
  } catch {
    // fail-open: a failing test run is the expected outcome of a mutation
    killed = true;
  } finally {
    writeFileSync(m.file, original);
  }
  console.log(`${m.name} ${killed ? 'KILLED' : 'SURVIVED'}`);
  if (!killed) failed++;
}
process.exit(failed === 0 ? 0 : 1);
