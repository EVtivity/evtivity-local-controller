// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Mutation check of the Phase 5 safety tests (the zone cycle, the budget, the zone status, the
// member readings, the 1.6 cut-off reserve): each mutation breaks one rule in the source, runs
// the tests that guard it, expects them to fail, and restores the file.
// Prints KILLED or SURVIVED per mutation; exit 1 when one survives or no longer applies.
// Usage: npx tsx test/mutation/zone.ts [Z1 Z3 ...]
// No Z2: the cycle's own hold of raises beside an unaccepted cut is a second layer; the
// package's entriesForRaises refuses the same raises (RaiseBasisChanged), so no test can tell.

import { inBothModes, integration, runMutations, type Mutation } from './runner.js';

const CYCLE = ['src/load-balancer/index.test.ts', 'test/property/zone-cycle.test.ts'];
const START = ['src/load-balancer/zone-session-start-pause.test.ts'];

const MUTATIONS: Mutation[] = [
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
    from: "      bounded: stored.kind === 'valid' && countedKw != null && countedKw <= budgetKw + EPSILON_KW,",
    to: '      bounded: true,',
    tests: CYCLE,
  },
  {
    name: 'Z6 a boot keeps the record (R7)',
    file: 'src/load-balancer/index.ts',
    from: "carryHeldRecords(expireWaits(read.entries, nowMs), ids).map((e) =>\n      booted.has(e.stationId) ? { ...e, limit: limitTransition(e.limit, { type: 'boot' }) } : e,",
    to: 'carryHeldRecords(expireWaits(read.entries, nowMs), ids).map((e) =>\n      e,',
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
  {
    name: 'Z11 every fixed load on each phase (review H1)',
    file: 'src/load-balancer/zone-tree.ts',
    from: 'Math.min(fixed.L1, fixed.L2, fixed.L3);',
    to: 'fixed.L1 + fixed.L2 + fixed.L3;',
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z12 no per-phase budget bound (review H1)',
    file: 'src/load-balancer/zone-tree.ts',
    from: 'Math.min(root.perPhaseCapacityKw ?? Number.POSITIVE_INFINITY, budgetPhaseKw)',
    to: 'root.perPhaseCapacityKw',
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z13 budget from any profile id (review M1, I14)',
    file: 'src/load-balancer/index.ts',
    from: "    profile['id'] === LOAD_MANAGEMENT_PROFILE_ID &&\n",
    to: '',
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z14 budget from any stack level (review M1, I14)',
    file: 'src/load-balancer/index.ts',
    from: "    profile['stackLevel'] === LOAD_MANAGEMENT_STACK_LEVEL &&\n",
    to: '',
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z15 a credit profile with validTo as the budget (review M1, I14)',
    file: 'src/load-balancer/index.ts',
    from: "    profile['validTo'] === undefined\n",
    to: '    true\n',
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z16 a clear by criteria removes the budget (review M1, I14)',
    file: 'src/load-balancer/index.ts',
    from: "      if (request['chargingProfileId'] !== LOAD_MANAGEMENT_PROFILE_ID) return 'Unknown';\n",
    to: '',
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z17 an unparseable budget record is no budget (review L14)',
    file: 'src/load-balancer/zone-budget.ts',
    from: '    // fail-closed (I1, LCD-71): the zone holds its members at 0 until the CSMS sends a budget.\n    return UNREADABLE;',
    to: '    return null;',
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z18 a budget record without kw is no budget (review L14)',
    file: 'src/load-balancer/zone-budget.ts',
    from: '    if (kw === undefined) return UNREADABLE;',
    to: '    if (kw === undefined) return null;',
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z19 the budget above the root capacity (review I13)',
    file: 'src/load-balancer/zone-budget.ts',
    from: 'return kw == null ? rootKw : Math.min(kw, rootKw);',
    to: 'return kw == null ? rootKw : kw;',
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z20 a new session never waits for its budget (LCD-76)',
    file: 'src/load-balancer/index.ts',
    from: '      awaitsBudget(s, budgetAtMs, linkUp, nowMs),',
    to: '      false,',
    tests: START,
  },
  {
    name: 'Z21 no 30 s cap on the wait (LCD-76)',
    file: 'src/load-balancer/zone-tree.ts',
    from: '  if (nowMs - seen >= SESSION_BUDGET_WAIT_MS) return false;\n',
    to: '',
    tests: START,
  },
  {
    name: 'Z22 a budget after the start does not end the wait (LCD-76)',
    file: 'src/load-balancer/zone-tree.ts',
    from: '  return budgetReceivedAtMs != null && budgetReceivedAtMs <= seen;',
    to: '  return budgetReceivedAtMs != null;',
    tests: START,
  },
  {
    name: 'Z23 waits while the CSMS link is down (LCD-76)',
    file: 'src/load-balancer/zone-tree.ts',
    from: '  if (!linkUp || seen === undefined) return false;',
    to: '  if (seen === undefined) return false;',
    tests: START,
  },
  {
    name: 'Z24 a session first seen mid-way waits (LCD-76)',
    file: 'src/zone/state.ts',
    from: "          ...(payload['eventType'] === 'Started' ? { startSeenAtMs: nowMs } : {}),",
    to: '          startSeenAtMs: nowMs,',
    tests: [...START, 'src/zone/state.test.ts'],
  },
  {
    name: 'Z25 the start sighting by the station clock (LCD-76)',
    file: 'src/zone/state.ts',
    from: "          ...(payload['eventType'] === 'Started' ? { startSeenAtMs: nowMs } : {}),",
    to: "          ...(payload['eventType'] === 'Started' ? { startSeenAtMs: Number.isFinite(ts) ? ts : nowMs } : {}),",
    tests: [...START, 'src/zone/state.test.ts'],
  },
  {
    name: 'Z26 a later event moves the start sighting (LCD-76)',
    file: 'src/zone/state.ts',
    from: '    const startSeenAtMs = same ? known.startSeenAtMs : session.startSeenAtMs;',
    to: '    const startSeenAtMs = session.startSeenAtMs;',
    tests: ['src/zone/state.test.ts'],
  },
  {
    name: 'Z27 a waiting session takes a share (LCD-76)',
    file: 'src/load-balancer/zone-tree.ts',
    from: '  const live = state.sessions(station.stationId).filter((s) => !waiting(s));',
    to: '  const live = state.sessions(station.stationId);',
    tests: START,
  },
  {
    name: 'Z28 the budget receipt time is never read (LCD-76)',
    file: 'src/load-balancer/zone-budget.ts',
    from: '    return this.#record?.receivedAtMs ?? null;',
    to: '    return null;',
    tests: START,
  },
  {
    name: 'Z29 an unreadable stored configuration sends no limits (U4, F1)',
    file: 'src/load-balancer/index.ts',
    from: "    if (stored.kind === 'unreadable') return hold(nowMs);",
    to: "    if (stored.kind === 'unreadable') return;",
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z30 stored text that is not JSON counts as no configuration (U4, F1)',
    file: 'src/load-balancer/stored-zone.ts',
    from: "    return { kind: 'unreadable', reason: 'not JSON' };",
    to: "    return { kind: 'none' };",
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z31 a stored body that fails the schema counts as no configuration (U4, F1)',
    file: 'src/load-balancer/stored-zone.ts',
    from: "    ? { kind: 'unreadable', reason: 'not a valid zone configuration' }",
    to: "    ? { kind: 'none' }",
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z32 a store read error counts as no configuration (U4, F1)',
    file: 'src/load-balancer/stored-zone.ts',
    from: '    raw = read();\n  } catch (err) {\n    return {',
    to: "    raw = read();\n  } catch (err) {\n    if (err != null) return { kind: 'none' };\n    return {",
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z33 a held member is sent its hold before the record (U4, I3)',
    file: 'src/load-balancer/index.ts',
    from: '    version = await records.write(version, entries);\n    const replies = await send(commands);',
    to: '    const replies = await send(commands);\n    version = await records.write(version, entries);',
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z34 a refused unit is not recorded (M1)',
    file: 'src/load-balancer/limit-replies.ts',
    from: '[...new Set([...rejected, unit])]',
    to: 'rejected',
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z35 a hold ignores the refused units (M1)',
    file: 'src/load-balancer/zone-hold.ts',
    from: '  const open = order.filter((u) => !rejected.includes(u));',
    to: '  const open = order;',
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z36 a hold never falls back to another profile id (M1)',
    file: 'src/load-balancer/zone-hold.ts',
    from: '  const profileId = exhausted && Math.floor(attempt / 2) % 2 === 1 ? other : usual;',
    to: '  const profileId = usual;',
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z37 a member that needed the fallback id is sent its own id again (M1)',
    file: 'src/load-balancer/zone-hold.ts',
    from: 'ids.includes(fallback) ? [fallback, own] : [own, fallback];',
    to: '[own, fallback];',
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z38 a held record is not carried over to the configuration id (L1)',
    file: 'src/load-balancer/index.ts',
    from: 'carryHeldRecords(expireWaits(read.entries, nowMs), ids)',
    to: 'expireWaits(read.entries, nowMs)',
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z39 no cut-off reserve while held (L2)',
    file: 'src/load-balancer/index.ts',
    from: "        if (!o.active() || stored.kind === 'none') return Promise.resolve('not_needed');",
    to: "        if (!o.active() || stored.kind !== 'valid') return Promise.resolve('not_needed');",
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z40 a held reserve is in force before its hold is accepted (L2)',
    file: 'src/load-balancer/index.ts',
    from: "        record?.state === 'accepted' && record.sentKw != null && record.sentKw <= EPSILON_KW,",
    to: '        true,',
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: 'Z41 a held zone reports bounded (L3)',
    file: 'src/load-balancer/index.ts',
    from: "      bounded: stored.kind === 'valid' && countedKw != null",
    to: '      bounded: countedKw != null',
    tests: ['src/load-balancer/index.test.ts'],
  },
  {
    name: "Z42 ZoneConfigHash names an unreadable configuration's hash (I1)",
    file: 'src/device-model/variables.ts',
    from: "validZone(readStoredZone(() => v.get('lc:zoneConfig')))?.hash ?? ''",
    to: "v.get('lc:zoneConfigHash') ?? ''",
    tests: ['src/device-model/index.test.ts'],
  },
];

// Every zone mutation is shared code: per mode, the zone and guard tests of both modes.
runMutations(
  inBothModes(MUTATIONS, () => true, {
    modeTests: ['test/property/member-guard.test.ts'],
    modeCommand: integration('universal'),
  }),
  process.argv,
);
