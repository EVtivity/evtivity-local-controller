// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { profileLimitKw } from '@evtivity/load-rules/load-management-profiles';
import { createLoadBalancer } from '../load-balancer/index.js';
import { ManualScheduler } from '../lib/scheduler.js';
import { memoryLogger } from '../testing/fakes.js';
import { LAYOUT, TREE_LAYOUT } from '../testing/layout.js';
import { configStations, parseZoneConfig } from './config.js';
import { compileLocalLayout, layoutStationIds } from './local-layout.js';
import { ZoneState } from './state.js';

const clone = <T>(v: T): T => structuredClone(v);

describe('local panel layout (Universal mode plan 5.2, Task 7)', () => {
  it('compiles to a zone configuration parseZoneConfig accepts, capacities at their Continuous Load (%)', () => {
    const result = compileLocalLayout(LAYOUT);
    if (!result.ok) throw new Error(result.problems.join('; '));
    expect(parseZoneConfig(result.body)).not.toBeNull();
    expect(result.zone.root.maxContinuousKw).toBeCloseTo(69, 6);
    expect(result.zone.root.children[0]?.maxContinuousKw).toBeCloseTo(
      (63 * 230 * 3 * 0.8) / 1000,
      6,
    );
    expect(configStations(result.zone.root).map((s) => [s.stationId, s.rateUnit])).toEqual([
      ['CS01', 'A'],
      ['CS02', 'A'],
    ]);
    expect(layoutStationIds(result.zone)).toEqual(['CS01', 'CS02']);
  });

  it('gives the same hash for the same layout whatever the key order, another for a change', () => {
    const a = compileLocalLayout(LAYOUT);
    const b = compileLocalLayout(
      JSON.parse(JSON.stringify({ root: LAYOUT.root, strategy: 'equal_share' })),
    );
    const changed = compileLocalLayout({ ...LAYOUT, strategy: 'priority_based' });
    if (!a.ok || !b.ok || !changed.ok) throw new Error('did not compile');
    expect(b.zone.hash).toBe(a.zone.hash);
    expect(changed.zone.hash).not.toBe(a.zone.hash);
  });

  it('refuses what the zone rule refuses and what the tree does not allow', () => {
    const repeated = clone(LAYOUT);
    const stations = repeated.root.children[0]?.stations;
    stations?.push(stations[0] as never);
    expect(compileLocalLayout(repeated)).toMatchObject({ ok: false });
    const bad: unknown[] = [
      { ...LAYOUT, root: { ...LAYOUT.root, phases: 2 } },
      { ...LAYOUT, root: { ...LAYOUT.root, continuousLoadPercent: 40 } },
      { ...LAYOUT, root: { ...LAYOUT.root, phases: undefined } },
      { ...LAYOUT, root: { ...LAYOUT.root, type: 'circuit' } },
      { ...LAYOUT, extra: true },
    ];
    for (const layout of bad) expect(compileLocalLayout(layout).ok).toBe(false);
    // Stations only on circuits, a sub-panel's phase connection only on a single-phase sub-panel.
    const onPanel = clone(TREE_LAYOUT) as unknown as {
      root: { children: Record<string, unknown>[] };
    };
    (onPanel.root.children[0] as Record<string, unknown>)['stations'] = [];
    expect(compileLocalLayout(onPanel).ok).toBe(false);
    const threePhaseConnected = clone(TREE_LAYOUT);
    (threePhaseConnected.root.children[0] as Record<string, unknown>)['phaseConnections'] = 'L1';
    expect(compileLocalLayout(threePhaseConnected).ok).toBe(false);
    const morePhases = {
      root: {
        type: 'panel',
        id: 'top',
        name: 'Top',
        phases: 1,
        voltageV: 230,
        breakerRatingAmps: 100,
        children: [
          { type: 'panel', id: 'sub', name: 'Sub', phases: 3, breakerRatingAmps: 40, children: [] },
        ],
      },
    };
    expect(compileLocalLayout(morePhases)).toMatchObject({
      ok: false,
      problems: ['sub: more phases than its parent'],
    });
    const underRated = clone(LAYOUT);
    const first = underRated.root.children[0]?.stations[0];
    if (first !== undefined) first.evses = [{ evseNumber: 1, kind: 'ac', ratingA: 32 }];
    expect(compileLocalLayout(underRated)).toMatchObject({
      ok: false,
      problems: ['CS01: max 22 kW is below EVSE 1 at 22.08 kW'],
    });
    const reused = clone(TREE_LAYOUT);
    (reused.root.children[1] as Record<string, unknown>)['id'] = 'p1';
    expect(compileLocalLayout(reused)).toMatchObject({
      ok: false,
      problems: ['p1: the id is used twice'],
    });
  });
});

describe('the full tree (owner decision 2026-12-18)', () => {
  const compiled = compileLocalLayout(TREE_LAYOUT);
  if (!compiled.ok) throw new Error(compiled.problems.join('; '));
  const root = compiled.zone.root;

  it('compiles a transformer, two sub-panels and circuits with per-phase capacity', () => {
    expect(root.type).toBe('transformer');
    // 150 kVA x 0.95 x 100 %.
    expect(root.maxContinuousKw).toBeCloseTo(142.5, 6);
    expect(root.perPhaseCapacityKw).toBeCloseTo(47.5, 6);
    const [p1, p2] = root.children;
    expect(p1?.perPhaseCapacityKw).toBe(20);
    expect(p2?.phases).toBe(1);
    expect(p2?.phaseConnections).toBe('L2');
    const c2 = p1?.children[1];
    expect(c2?.phaseConnections).toBe('L1');
    expect(c2?.maxContinuousKw).toBeCloseTo((32 * 230 * 0.8) / 1000, 6);
    expect(configStations(root).find((s) => s.stationId === 'B1')?.circuitPhases).toBe(1);
  });

  it('U1: every node and every phase stays within its limit with every station charging', async () => {
    const state = new ZoneState();
    const scheduler = new ManualScheduler(1_000_000);
    const held = new Map<string, number>();
    const records = { version: 0, value: '[]' as string | null };
    const budget = { version: 0, value: null as string | null };
    const lb = createLoadBalancer({
      store: {
        readZoneRecords: () => Promise.resolve({ ...records }),
        writeZoneRecords: (v, value) => {
          records.version = v + 1;
          records.value = value;
          return Promise.resolve(records.version);
        },
        readBudgetRecord: () => Promise.resolve({ ...budget }),
        writeBudgetRecord: (v, value) => {
          budget.version = v + 1;
          budget.value = value;
          return Promise.resolve(budget.version);
        },
      },
      state,
      config: { read: () => JSON.stringify(compiled.body), write: () => Promise.resolve() },
      active: () => true,
      linkUp: () => false,
      call: (stationId, _a, payload) => {
        const station = configStations(root).find((s) => s.stationId === stationId);
        const phases = station?.circuitPhases ?? 3;
        const kw =
          profileLimitKw(payload['chargingProfile'], { rateUnit: 'A', voltageV: 230, phases }) ?? 0;
        held.set(stationId, kw);
        return Promise.resolve({ status: 'Accepted' });
      },
      protocolOf: () => 'ocpp2.1',
      scheduler,
      logger: memoryLogger().logger,
      reportStatus: () => undefined,
    });
    await lb.init();
    for (const s of configStations(root)) {
      state.connected(s.stationId);
      state.observeCall(
        s.stationId,
        'TransactionEvent',
        {
          eventType: 'Started',
          timestamp: new Date(scheduler.now()).toISOString(),
          transactionInfo: { transactionId: `T-${s.stationId}` },
          evse: { id: 1 },
        },
        scheduler.now(),
      );
    }
    for (let i = 0; i < 4; i++) {
      scheduler.advance(10_000);
      lb.trigger();
      scheduler.advance(0);
      await lb.idle();
    }
    const kw = (id: string): number => held.get(id) ?? 22;
    const node = (...path: number[]) => {
      let n = root;
      for (const i of path) {
        const child = n.children[i];
        if (child === undefined) throw new Error('no such node');
        n = child;
      }
      return n;
    };
    // Node totals.
    expect(kw('A1') + kw('A2')).toBeLessThanOrEqual(node(0, 0).maxContinuousKw + 1e-6);
    expect(kw('B1')).toBeLessThanOrEqual(node(0, 1).maxContinuousKw + 1e-6);
    expect(kw('O1')).toBeLessThanOrEqual(node(1).maxContinuousKw + 1e-6);
    const all = ['A1', 'A2', 'B1', 'O1'].reduce((s, id) => s + kw(id), 0);
    expect(all).toBeLessThanOrEqual(root.maxContinuousKw + 1e-6);
    // Phases of the garage panel: A1 and A2 a third on each, B1 all on L1.
    const p1L1 = (kw('A1') + kw('A2')) / 3 + kw('B1');
    expect(p1L1).toBeLessThanOrEqual(20 + 1e-6);
    // Transformer L2: the garage third plus the office sub-panel in full.
    const txL2 = (kw('A1') + kw('A2')) / 3 + kw('O1');
    expect(txL2).toBeLessThanOrEqual(47.5 + 1e-6);
    expect(all).toBeGreaterThan(0);
    lb.close();
  });
});
