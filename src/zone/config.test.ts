// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { configStations, parseZoneConfig } from './config.js';

const node = (over: Record<string, unknown>) => ({
  type: 'panel',
  id: 'p',
  name: 'P',
  maxContinuousKw: 50,
  safetyMarginKw: 0,
  unmanagedLoadKw: 0,
  supplyLoadKw: 0,
  supplySinglePhaseLoadKw: 0,
  localGenerationKw: 0,
  phases: 3,
  breakerRatingAmps: 80,
  voltageV: 230,
  oversubscriptionRatio: 1,
  phaseConnections: null,
  perPhaseCapacityKw: null,
  stations: [],
  children: [],
  ...over,
});

const station = (id: string, stationId = `CS-${id}`) => ({
  id,
  stationId,
  circuitId: 'c',
  maxPowerKw: 22,
  loadPriority: 1,
  configuredMinPowerKw: 0,
  rateUnit: 'A',
  profileId: 100,
  limitMethod: 'station_max',
  balancingMode: 'station',
});

const config = (root: unknown) => ({
  schemaVersion: 2,
  hash: 'c'.repeat(64),
  strategy: 'equal_share',
  root,
});

describe('zone configuration (plan 7.6)', () => {
  it('accepts a panel tree with stations on circuits', () => {
    const parsed = parseZoneConfig(
      config(node({ children: [node({ type: 'circuit', id: 'c', stations: [station('a')] })] })),
    );
    expect(parsed?.strategy).toBe('equal_share');
    expect(configStations(parsed?.root ?? (node({}) as never)).map((s) => s.id)).toEqual(['a']);
  });

  it('refuses anything else, so the last valid configuration stays', () => {
    const circuit = (stations: unknown[]) => node({ type: 'circuit', id: 'c', stations });
    for (const bad of [
      null,
      { ...config(node({})), schemaVersion: 1 },
      { ...config(node({})), hash: 'short' },
      { ...config(node({})), strategy: 'departure_aware' },
      config(circuit([])),
      config(node({ stations: [station('a')] })),
      config(node({ children: [circuit([station('a'), station('a', 'other')])] })),
      config(node({ children: [circuit([station('a'), station('b', 'CS-a')])] })),
      config(node({ children: [circuit([{ ...station('a'), limitMethod: 'evse_defaults_l1' }])] })),
      config(node({ children: [circuit([{ ...station('a'), maxPowerKw: Number.NaN }])] })),
      config(node({ voltageV: 0 })),
      config(
        node({
          children: [circuit(Array.from({ length: 201 }, (_, i) => station(`s${String(i)}`)))],
        }),
      ),
    ]) {
      expect(parseZoneConfig(bad)).toBeNull();
    }
  });

  it('I10 accepts every field the CSMS sends and refuses an unknown one or a tree deeper than MAX_ZONE_DEPTH', () => {
    const full = {
      ...station('a'),
      configuredMinPowerKw: 1,
      hasDcEvse: false,
      hasAcEvse: true,
      profileIdReported: true,
      ocpp2x: true,
      ocppProtocol: 'ocpp2.1',
      maxStackLevel: 9,
      supportedRateUnits: ['A', 'W'],
      provenRateUnits: ['A'],
      circuitVoltageV: 230,
      circuitPhases: 3,
      circuitCapacityKw: 22,
      usesUnits: true,
      supplyPhases: 3,
      supplyPanelPhase: null,
      singlePhaseOnThreePhase: false,
      stationEvses: [
        { evseNumber: 1, unitId: 'u1', kind: 'ac', typedKind: 'ac', ratingA: 32, ratingKw: 22 },
      ],
      unitEvses: [{ evseNumber: 1, unitId: 'u1', kind: 'ac', ratingA: 32, ratingKw: 22 }],
      unitBudgets: [
        {
          unitId: 'u1',
          unitName: 'Box 1',
          kind: 'ac',
          maxCurrentA: 32,
          phases: 3,
          maxPowerKw: null,
          continuousLoad: { percent: 80, source: 'country' },
        },
      ],
    };
    const circuit = (over: Record<string, unknown>, stations: unknown[] = [full]) =>
      node({ type: 'circuit', id: 'c', stations, ...over });
    const root = (child: unknown, over: Record<string, unknown> = {}) =>
      node({
        transformerKind: 'service',
        continuousLoad: { percent: 100, source: 'set' },
        ownVoltageV: null,
        children: [child],
        ...over,
      });
    expect(parseZoneConfig(config(root(circuit({}))))).not.toBeNull();
    expect(parseZoneConfig(config(root(circuit({}), { supplyCreditKw: 50 })))).toBeNull();
    expect(parseZoneConfig(config(root(circuit({}, [{ ...full, futureField: 1 }]))))).toBeNull();
    expect(
      parseZoneConfig(
        config(
          root(circuit({}, [{ ...full, stationEvses: [{ ...full.stationEvses[0], extra: 1 }] }])),
        ),
      ),
    ).toBeNull();
    let deep: Record<string, unknown> = circuit({});
    for (let i = 0; i < 16; i++) deep = node({ id: `p${String(i)}`, children: [deep] });
    expect(parseZoneConfig(config(deep))).toBeNull();
  });
});
