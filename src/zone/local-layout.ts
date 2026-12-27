// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  CONTINUOUS_LOAD_PERCENT_RANGE,
  SUB_PANEL_PHASE_CONNECTIONS,
  TRANSFORMER_LOADING_LIMIT_RANGE,
  TRANSFORMER_POWER_FACTOR_RANGE,
  TRANSFORMER_RATED_KVA_RANGE,
  circuitConductorPhases,
  computeMaxContinuousKw,
  computeTransformerCapacityKw,
} from '@evtivity/load-rules/load-allocation';
import { LOAD_MANAGEMENT_PROFILE_ID } from '@evtivity/load-rules/load-management-profiles';
import { ZONE_SCHEMA_VERSION } from '@evtivity/load-rules/load-management-zone';
import { MAX_ZONE_STATIONS, parseZoneConfig, type ZoneConfig } from './config.js';

/**
 * The electrical tree an operator enters on the admin page in Universal mode (plan 5.2, owner
 * decision 2026-12-18): a service transformer or a panel on top, sub-panels at any depth the zone
 * allows, circuits under panels and stations on circuits, with phases, phase connections and
 * per-phase capacity. It compiles to the zone configuration the CSMS sends in EVtivity mode, so
 * one validator (`parseZoneConfig`) and one set of load management rules serve both modes. Unit
 * boxes stay EVtivity mode only.
 */
const kw = z.number().min(0).max(1_000_000);
const percent = z
  .number()
  .int()
  .min(CONTINUOUS_LOAD_PERCENT_RANGE.min)
  .max(CONTINUOUS_LOAD_PERCENT_RANGE.max);
const STATION_ID = /^[A-Za-z0-9*\-_=:+|@.]{1,128}$/;
const NODE_ID = /^[a-z0-9-]{1,64}$/;
/** Circuit phase connections on a three-phase panel: one, two or three of its phases. */
export const CIRCUIT_PHASES = ['L1', 'L2', 'L3', 'L1L2', 'L1L3', 'L2L3', 'L1L2L3'] as const;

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
export type LocalStation = z.infer<typeof localStation>;

const common = {
  id: z.string().regex(NODE_ID, 'lower-case letters, digits and hyphens'),
  name: z.string().min(1).max(255),
  safetyMarginKw: kw.default(0),
  unmanagedLoadKw: kw.default(0),
};

const localCircuit = z.strictObject({
  type: z.literal('circuit'),
  ...common,
  breakerRatingAmps: z.number().positive().max(100_000),
  continuousLoadPercent: percent.default(80),
  /** The phases of a three-phase panel the circuit uses; all of them when absent. */
  phaseConnections: z.enum(CIRCUIT_PHASES).optional(),
  stations: z.array(localStation).max(MAX_ZONE_STATIONS).default([]),
});
export type LocalCircuit = z.infer<typeof localCircuit>;

export interface LocalPanel {
  type: 'panel';
  id: string;
  name: string;
  safetyMarginKw: number;
  unmanagedLoadKw: number;
  breakerRatingAmps: number;
  continuousLoadPercent: number;
  /** 1 or 3; a sub-panel takes its parent's when absent. */
  phases?: 1 | 3 | undefined;
  /** Phase to neutral voltage (three-phase) or the panel voltage; a sub-panel's parent's when absent. */
  voltageV?: number | undefined;
  /** A single-phase sub-panel of a three-phase parent: the parent phases that feed it. */
  phaseConnections?: (typeof SUB_PANEL_PHASE_CONNECTIONS)[number] | undefined;
  /** A lower per-phase capacity than a third of the panel's, kW (three-phase only). */
  perPhaseCapacityKw?: number | undefined;
  children: (LocalPanel | LocalCircuit)[];
}

const localPanel: z.ZodType<LocalPanel> = z.lazy(() =>
  z.strictObject({
    type: z.literal('panel'),
    ...common,
    breakerRatingAmps: z.number().positive().max(100_000),
    continuousLoadPercent: percent.default(80),
    phases: z.union([z.literal(1), z.literal(3)]).optional(),
    voltageV: z.number().positive().max(100_000).optional(),
    phaseConnections: z.enum(SUB_PANEL_PHASE_CONNECTIONS).optional(),
    perPhaseCapacityKw: kw.optional(),
    children: z
      .array(z.union([localPanel, localCircuit]))
      .max(500)
      .default([]),
  }),
);

const localTransformer = z.strictObject({
  type: z.literal('transformer'),
  ...common,
  ratedKva: z.number().min(TRANSFORMER_RATED_KVA_RANGE.min).max(TRANSFORMER_RATED_KVA_RANGE.max),
  powerFactor: z
    .number()
    .min(TRANSFORMER_POWER_FACTOR_RANGE.min)
    .max(TRANSFORMER_POWER_FACTOR_RANGE.max)
    .default(TRANSFORMER_POWER_FACTOR_RANGE.default),
  loadingLimitPercent: z
    .number()
    .min(TRANSFORMER_LOADING_LIMIT_RANGE.min)
    .max(TRANSFORMER_LOADING_LIMIT_RANGE.max)
    .default(TRANSFORMER_LOADING_LIMIT_RANGE.default),
  phases: z.union([z.literal(1), z.literal(3)]),
  voltageV: z.number().positive().max(100_000),
  perPhaseCapacityKw: kw.optional(),
  children: z.array(localPanel).max(500).default([]),
});
export type LocalTransformer = z.infer<typeof localTransformer>;

export const localLayoutSchema = z.strictObject({
  strategy: z.enum(['equal_share', 'priority_based']).default('equal_share'),
  root: z.union([localTransformer, localPanel]),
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

const BASE_NODE = {
  supplyLoadKw: 0,
  supplySinglePhaseLoadKw: 0,
  localGenerationKw: 0,
  oversubscriptionRatio: 1,
};

/**
 * Compiles a local layout into the zone configuration. Capacities follow the CSMS tree writer:
 * a panel or circuit is its breaker at its Continuous Load (%) on its conductor phases
 * (`computeMaxContinuousKw`), a transformer its kVA x power factor x loading limit
 * (`computeTransformerCapacityKw`); a three-phase panel or transformer is also held per phase to
 * a third of that, or a lower per-phase capacity the operator sets. A sub-panel and a circuit take
 * their parent's voltage and phases. The result passes `parseZoneConfig` or the compile fails.
 */
export function compileLocalLayout(input: unknown): CompileResult {
  const parsed = localLayoutSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      problems: parsed.error.issues.map((i) => `${i.path.join('.') || '(layout)'}: ${i.message}`),
    };
  }
  const problems: string[] = [];
  const ids = new Set<string>();
  const seen = (id: string): void => {
    if (ids.has(id)) problems.push(`${id}: the id is used twice`);
    ids.add(id);
  };
  const perPhase = (phases: number, maxKw: number, override: number | undefined): number | null =>
    phases === 3 ? Math.min(maxKw / 3, override ?? Number.POSITIVE_INFINITY) : null;

  const station = (
    s: LocalStation,
    circuitId: string,
    volts: number,
    conductors: number,
    capacityKw: number,
  ): Record<string, unknown> => ({
    id: s.stationId,
    stationId: s.stationId,
    circuitId,
    maxPowerKw: s.maxPowerKw,
    loadPriority: s.loadPriority,
    configuredMinPowerKw: s.minPowerKw,
    rateUnit: s.rateUnit,
    profileId: LOAD_MANAGEMENT_PROFILE_ID,
    limitMethod: 'station_max',
    balancingMode: 'station',
    circuitVoltageV: volts,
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

  const circuit = (
    c: LocalCircuit,
    panelPhases: number,
    volts: number,
  ): Record<string, unknown> => {
    seen(c.id);
    if (c.phaseConnections !== undefined && panelPhases !== 3) {
      problems.push(`${c.id}: phase connections need a three-phase panel`);
    }
    const conductors = circuitConductorPhases(c.phaseConnections ?? null, panelPhases);
    // An EVSE may draw its rating on the circuit's phases whatever the station maximum says (the
    // cycle's ceilings), so a station maximum below it would undercount the station (review L2).
    for (const s of c.stations) {
      for (const e of s.evses) {
        const evseKw = (e.ratingA * volts * conductors) / 1000;
        if (s.maxPowerKw + 1e-9 < evseKw) {
          problems.push(
            `${s.stationId}: max ${String(s.maxPowerKw)} kW is below EVSE ${String(e.evseNumber)} at ${evseKw.toFixed(2)} kW`,
          );
        }
      }
    }
    const maxKw = computeMaxContinuousKw(
      c.breakerRatingAmps,
      volts,
      conductors,
      c.continuousLoadPercent,
    );
    return {
      ...BASE_NODE,
      type: 'circuit',
      id: c.id,
      name: c.name,
      maxContinuousKw: maxKw,
      continuousLoad: { percent: c.continuousLoadPercent, source: 'set' },
      safetyMarginKw: c.safetyMarginKw,
      unmanagedLoadKw: c.unmanagedLoadKw,
      phases: panelPhases,
      breakerRatingAmps: c.breakerRatingAmps,
      voltageV: volts,
      phaseConnections: c.phaseConnections ?? null,
      perPhaseCapacityKw: null,
      stations: c.stations.map((s) => station(s, c.id, volts, conductors, maxKw)),
      children: [],
    };
  };

  const panel = (
    p: LocalPanel,
    parent: { phases: number; voltageV: number } | null,
  ): Record<string, unknown> => {
    seen(p.id);
    const phases = p.phases ?? parent?.phases;
    const volts = p.voltageV ?? parent?.voltageV;
    if (phases === undefined || volts === undefined) {
      problems.push(`${p.id}: the top panel needs its phases and voltage`);
      return {};
    }
    if (parent !== null && phases > parent.phases) {
      problems.push(`${p.id}: more phases than its parent`);
    }
    if (p.phaseConnections !== undefined && !(phases === 1 && parent?.phases === 3)) {
      problems.push(
        `${p.id}: phase connections are for a single-phase sub-panel of a three-phase parent`,
      );
    }
    const maxKw = computeMaxContinuousKw(
      p.breakerRatingAmps,
      volts,
      phases === 3 ? 3 : 1,
      p.continuousLoadPercent,
    );
    return {
      ...BASE_NODE,
      type: 'panel',
      id: p.id,
      name: p.name,
      maxContinuousKw: maxKw,
      continuousLoad: { percent: p.continuousLoadPercent, source: 'set' },
      safetyMarginKw: p.safetyMarginKw,
      unmanagedLoadKw: p.unmanagedLoadKw,
      phases,
      breakerRatingAmps: p.breakerRatingAmps,
      voltageV: volts,
      phaseConnections: p.phaseConnections ?? null,
      perPhaseCapacityKw: perPhase(phases, maxKw, p.perPhaseCapacityKw),
      stations: [],
      children: p.children.map((child) =>
        child.type === 'circuit'
          ? circuit(child, phases, volts)
          : panel(child, { phases, voltageV: volts }),
      ),
    };
  };

  const layout = parsed.data;
  const r = layout.root;
  let tree: Record<string, unknown>;
  if (r.type === 'transformer') {
    seen(r.id);
    const maxKw =
      computeTransformerCapacityKw(r.ratedKva, r.powerFactor, r.loadingLimitPercent) ?? 0;
    tree = {
      ...BASE_NODE,
      type: 'transformer',
      transformerKind: 'service',
      id: r.id,
      name: r.name,
      maxContinuousKw: maxKw,
      safetyMarginKw: r.safetyMarginKw,
      unmanagedLoadKw: r.unmanagedLoadKw,
      phases: r.phases,
      breakerRatingAmps: 0,
      voltageV: r.voltageV,
      phaseConnections: null,
      perPhaseCapacityKw: perPhase(r.phases, maxKw, r.perPhaseCapacityKw),
      stations: [],
      children: r.children.map((p) => panel(p, { phases: r.phases, voltageV: r.voltageV })),
    };
  } else {
    tree = panel(r, null);
  }
  if (problems.length > 0) return { ok: false, problems };
  const withoutHash = { schemaVersion: ZONE_SCHEMA_VERSION, strategy: layout.strategy, root: tree };
  const hash = createHash('sha256').update(canonical(withoutHash)).digest('hex');
  const body = { ...withoutHash, hash };
  const zone = parseZoneConfig(body);
  if (zone == null) {
    return {
      ok: false,
      problems: [
        'the layout does not form a valid zone (a repeated station, a station off a circuit, or too deep)',
      ],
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
