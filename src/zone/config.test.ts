// Copyright (c) 2026 EVtivity. All rights reserved.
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
  minPowerKw: 0,
  rateUnit: 'A',
  profileId: 100,
  limitMethod: 'station_max',
  balancingMode: 'station',
});

const config = (root: unknown) => ({
  schemaVersion: 1,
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
      { ...config(node({})), schemaVersion: 2 },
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
});
