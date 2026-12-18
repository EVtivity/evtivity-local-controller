// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  CONTINUOUS_LOAD_PERCENT_RANGE,
  circuitConductorPhases,
  computeMaxContinuousKw,
} from '@evtivity/load-rules/load-allocation';
import { LOAD_MANAGEMENT_PROFILE_ID } from '@evtivity/load-rules/load-management-profiles';
import { MAX_ZONE_STATIONS, parseZoneConfig, type ZoneConfig } from './config.js';

/**
 * The panel layout an operator enters on the admin page in Universal mode (plan 5.2): one root
 * panel, nested circuits, stations on circuits. It compiles to the zone configuration the CSMS
 * sends in EVtivity mode, so one validator (`parseZoneConfig`) and one set of load management rules
 * serve both modes. Unit boxes, phase connections and per-phase capacity stay EVtivity mode only.
 */
const kw = z.number().min(0).max(1_000_000);
const percent = z
  .number()
  .int()
  .min(CONTINUOUS_LOAD_PERCENT_RANGE.min)
  .max(CONTINUOUS_LOAD_PERCENT_RANGE.max);
const STATION_ID = /^[A-Za-z0-9*\-_=:+|@.]{1,128}$/;

const localEvse = z.strictObject({
  evseNumber: z.int().min(1).max(1000),
  kind: z.enum(['ac', 'dc']),
  /** The EVSE rating in A per phase (AC) or the DC output current. */
  ratingA: z.number().positive().max(10_000),
});

const localStation = z.strictObject({
  stationId: z.string().regex(STATION_ID, 'must be an OCPP identifierString'),
  maxPowerKw: kw,
  minPowerKw: kw.default(0),
  loadPriority: z.int().min(1).max(10).default(5),
  rateUnit: z.enum(['A', 'W']).default('A'),
  evses: z.array(localEvse).min(1).max(100),
});

/** The electrical fields of a panel or circuit. */
const electrical = {
  name: z.string().min(1).max(255),
  breakerRatingAmps: z.number().positive().max(100_000),
  continuousLoadPercent: percent.default(80),
  safetyMarginKw: kw.default(0),
  unmanagedLoadKw: kw.default(0),
};

export interface LocalCircuit {
  id: string;
  name: string;
  breakerRatingAmps: number;
  continuousLoadPercent: number;
  safetyMarginKw: number;
  unmanagedLoadKw: number;
  stations: z.infer<typeof localStation>[];
  circuits: LocalCircuit[];
}

const localCircuit: z.ZodType<LocalCircuit> = z.lazy(() =>
  z.strictObject({
    id: z.string().regex(/^[a-z0-9-]{1,64}$/, 'lower-case letters, digits and hyphens'),
    ...electrical,
    stations: z.array(localStation).max(MAX_ZONE_STATIONS).default([]),
    circuits: z.array(localCircuit).max(100).default([]),
  }),
);

export const localLayoutSchema = z.strictObject({
  strategy: z.enum(['equal_share', 'priority_based']).default('equal_share'),
  root: z.strictObject({
    ...electrical,
    phases: z.union([z.literal(1), z.literal(3)]),
    /** Phase to neutral voltage (three-phase) or the panel voltage (single-phase). */
    voltageV: z.number().positive().max(100_000),
    circuits: z.array(localCircuit).min(1).max(100),
  }),
});

export type LocalLayout = z.infer<typeof localLayoutSchema>;

/** Canonical JSON (keys sorted at every level), the input of the configuration hash. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The outcome of a compile: the zone configuration, or the problems a form shows. */
export type CompileResult =
  { ok: true; zone: ZoneConfig; body: unknown } | { ok: false; problems: string[] };

/**
 * Compiles a local layout into the zone configuration (`ZoneConfig` body plus its parsed form).
 * Every capacity is the breaker at its Continuous Load (%) (`computeMaxContinuousKw`, the CSMS
 * tree writer's rule); a circuit takes its panel's voltage and phases. The result passes
 * `parseZoneConfig` or the compile fails: nothing that rule refuses is ever stored.
 */
export function compileLocalLayout(input: unknown): CompileResult {
  const parsed = localLayoutSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      problems: parsed.error.issues.map((i) => `${i.path.join('.') || '(layout)'}: ${i.message}`),
    };
  }
  const layout = parsed.data;
  const { phases, voltageV } = layout.root;
  const conductors = circuitConductorPhases(null, phases);
  const node = (
    type: 'panel' | 'circuit',
    id: string,
    n: {
      name: string;
      breakerRatingAmps: number;
      continuousLoadPercent: number;
      safetyMarginKw: number;
      unmanagedLoadKw: number;
    },
  ) => ({
    type,
    id,
    name: n.name,
    maxContinuousKw: computeMaxContinuousKw(
      n.breakerRatingAmps,
      voltageV,
      conductors,
      n.continuousLoadPercent,
    ),
    continuousLoad: { percent: n.continuousLoadPercent, source: 'set' as const },
    safetyMarginKw: n.safetyMarginKw,
    unmanagedLoadKw: n.unmanagedLoadKw,
    supplyLoadKw: 0,
    supplySinglePhaseLoadKw: 0,
    localGenerationKw: 0,
    phases,
    breakerRatingAmps: n.breakerRatingAmps,
    voltageV,
    oversubscriptionRatio: 1,
    phaseConnections: null,
    perPhaseCapacityKw: null,
  });
  const station = (s: z.infer<typeof localStation>, circuitId: string, capacityKw: number) => ({
    id: s.stationId,
    stationId: s.stationId,
    circuitId,
    maxPowerKw: s.maxPowerKw,
    loadPriority: s.loadPriority,
    minPowerKw: s.minPowerKw,
    rateUnit: s.rateUnit,
    profileId: LOAD_MANAGEMENT_PROFILE_ID,
    limitMethod: 'station_max' as const,
    balancingMode: 'station' as const,
    circuitVoltageV: voltageV,
    circuitPhases: conductors,
    circuitCapacityKw: capacityKw,
    hasAcEvse: s.evses.some((e) => e.kind === 'ac'),
    hasDcEvse: s.evses.some((e) => e.kind === 'dc'),
    stationEvses: s.evses.map((e) => ({
      evseNumber: e.evseNumber,
      unitId: null,
      kind: e.kind,
      typedKind: e.kind,
      ratingA: e.ratingA,
      ratingKw: null,
    })),
  });
  const circuit = (c: LocalCircuit): Record<string, unknown> => {
    const base = node('circuit', c.id, c);
    return {
      ...base,
      stations: c.stations.map((s) => station(s, c.id, base.maxContinuousKw)),
      children: c.circuits.map(circuit),
    };
  };
  const tree = {
    ...node('panel', 'root', layout.root),
    stations: [],
    children: layout.root.circuits.map(circuit),
  };
  const withoutHash = { schemaVersion: 1, strategy: layout.strategy, root: tree };
  const hash = createHash('sha256').update(canonical(withoutHash)).digest('hex');
  const body = { ...withoutHash, hash };
  const zone = parseZoneConfig(body);
  if (zone == null) {
    return {
      ok: false,
      problems: ['the layout does not form a valid zone (repeated ids or stations, or too deep)'],
    };
  }
  return { ok: true, zone, body };
}

/** The station ids a layout places, sorted (the admission set of U2). */
export function layoutStationIds(zone: ZoneConfig): string[] {
  const out: string[] = [];
  const walk = (n: ZoneConfig['root']): void => {
    for (const s of n.stations) out.push(s.stationId);
    n.children.forEach(walk);
  };
  walk(zone.root);
  return out.sort();
}
